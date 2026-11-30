import type { UIMessageChunk } from "ai";
import type { Result } from "./closing";
import type { ChatToolName, ToolAnswer } from "./types";

/*
  One answer, as the page receives it. The model's part is watched: when it does
  not start, stops half way, fails or takes too long, it is left, and what the
  flow itself decides next is run here instead. Words come through a block at a
  time, so a sentence that was cut is not shown, and every answer ends on words.
*/

export const SLOW_LINE = "The model is slow right now. Please send it again.";
export const WETH_LINE = "This demo gives WETH, not ETH. Shall I go ahead with WETH?";

/** How long the model may be silent: normally it starts in a second or two, an overloaded one took 11 to 17. */
export const MODEL_WAIT_MS = 12_000;
/** After this long no more is left to the model in an answer: the rest must fit the function's 60 seconds. */
export const MODEL_TOTAL_MS = 35_000;

export type Ended = { results: Result[]; /** The model's words came after the last tool. */ said: boolean; /** The model was left before it finished. */ cut: boolean };

export type AnswerDeps = {
  /** The model's part of the answer; null when there is none in it. */
  model: { stream: ReadableStream<UIMessageChunk>; stop: () => void } | null;
  waitMs: number;
  totalMs: number;
  /** The person stopped the answer, or the page is gone. */
  signal?: AbortSignal;
  /** The next tool the server runs, given what ran in this answer; null when it is not the server's to go on. */
  next: (results: readonly Result[]) => ChatToolName | null;
  call: (name: ChatToolName, toolCallId: string) => Promise<ToolAnswer>;
  /** The words the answer ends on; null when the model's own are enough. */
  end: (e: Ended) => string | null;
};

const TIMED_OUT = Symbol("timed out");

/** `p`, unless `ms` pass first (null: however long it takes) or the person stopped the answer. */
async function within<T>(p: Promise<T>, ms: number | null, signal: AbortSignal | undefined): Promise<T | typeof TIMED_OUT> {
  if (signal?.aborted) return TIMED_OUT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<typeof TIMED_OUT>((r) => {
        if (ms !== null) timer = setTimeout(() => r(TIMED_OUT), Math.max(0, ms));
        onAbort = () => r(TIMED_OUT);
        signal?.addEventListener("abort", onAbort);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** The whole sentences of a text that was cut. */
function wholeSentences(text: string): string {
  return /^[\s\S]*[.!?](?=\s|$)/.exec(text)?.[0].trim() ?? "";
}

const step = (...chunks: UIMessageChunk[]): UIMessageChunk[] => [{ type: "start-step" }, ...chunks, { type: "finish-step" }];
const words = (id: string, text: string): UIMessageChunk[] => [
  { type: "text-start", id },
  { type: "text-delta", id, delta: text },
  { type: "text-end", id },
];

export async function* answer(d: AnswerDeps): AsyncGenerator<UIMessageChunk> {
  const results: Result[] = [];
  let said = false;
  let cut = false;
  if (!d.model) yield { type: "start" };
  else {
    const until = Date.now() + d.totalMs;
    const names = new Map<string, string>();
    const running = new Set<string>();
    const text = new Map<string, string>();
    let started = false;
    let inStep = false;
    const reader = d.model.stream.getReader();
    while (!cut) {
      // A tool takes the time it takes; only the model's silence is counted.
      const read = await within(reader.read(), running.size > 0 ? null : Math.min(d.waitMs, until - Date.now()), d.signal).catch(() => TIMED_OUT);
      if (read === TIMED_OUT) {
        cut = true;
        break;
      }
      const { done, value: chunk } = read as ReadableStreamReadResult<UIMessageChunk>;
      if (done) break;
      switch (chunk.type) {
        case "error":
        case "abort":
          cut = true;
          break;
        case "finish":
        case "tool-input-start":
        case "tool-input-delta":
          // A call is shown once it is whole; the end is ours to write.
          break;
        case "text-start":
          text.set(chunk.id, "");
          break;
        case "text-delta":
          text.set(chunk.id, (text.get(chunk.id) ?? "") + chunk.delta);
          break;
        case "text-end": {
          const whole = text.get(chunk.id)?.trim();
          text.delete(chunk.id);
          if (whole) {
            yield* words(chunk.id, whole);
            said = true;
          }
          break;
        }
        case "tool-input-available":
          names.set(chunk.toolCallId, chunk.toolName);
          running.add(chunk.toolCallId);
          yield chunk;
          break;
        case "tool-output-available":
          running.delete(chunk.toolCallId);
          results.push({ name: names.get(chunk.toolCallId) ?? "", output: chunk.output as ToolAnswer });
          said = false;
          yield chunk;
          break;
        case "tool-output-error":
          running.delete(chunk.toolCallId);
          yield chunk;
          break;
        default:
          if (chunk.type === "start") started = true;
          if (chunk.type === "start-step") inStep = true;
          if (chunk.type === "finish-step") inStep = false;
          yield chunk;
      }
    }
    if (cut) {
      d.model.stop();
      void reader.cancel().catch(() => {});
    }
    if (!started) yield { type: "start" };
    const left = [...text].map(([id, t]) => [id, wholeSentences(t)] as const).filter(([, t]) => t);
    if (left.length > 0 && !inStep) {
      yield { type: "start-step" };
      inStep = true;
    }
    for (const [id, t] of left) {
      yield* words(id, t);
      said = true;
    }
    if (inStep) yield { type: "finish-step" };
  }

  for (let n = 1, name = d.next(results); name; name = d.next(results), n++) {
    const toolCallId = `server-${n}`;
    yield { type: "start-step" };
    yield { type: "tool-input-available", toolCallId, toolName: name, input: {} };
    const output = await d.call(name, toolCallId);
    results.push({ name, output });
    said = false;
    yield { type: "tool-output-available", toolCallId, output };
    yield { type: "finish-step" };
  }

  const last = d.end({ results, said, cut });
  if (last) yield* step(...words("closing", last));
  yield { type: "finish" };
}

export function streamOf(chunks: AsyncGenerator<UIMessageChunk>, onCancel: () => void): ReadableStream<UIMessageChunk> {
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await chunks.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      onCancel();
      void chunks.return(undefined).catch(() => {});
    },
  });
}
