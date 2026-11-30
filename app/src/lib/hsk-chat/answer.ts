import type { UIMessageChunk } from "ai";
import type { Result } from "./closing";
import type { ChatToolName, ToolAnswer } from "./types";

/*
  One answer, as the page receives it. The model's part is watched: when it does
  not start, stops half way, fails or takes too long, it is left, and what the
  flow itself decides next is run here instead. Only a tool that is really
  running is waited for, and none past the answer's own deadline. Words come
  through a block at a time, so a sentence that was cut is not shown; a call is
  shown once it runs; and every answer ends on words.
*/

export const SLOW_LINE = "The model is slow right now. Please send it again.";
export const LATE_LINE = "This is taking longer than usual. Say \u201ccheck again\u201d to go on.";
export const WETH_LINE = "This demo gives WETH, not ETH. Shall I go ahead with WETH?";

/** How long the model may be silent: normally it starts in a second or two, an overloaded one took 11 to 17. */
export const MODEL_WAIT_MS = 12_000;
/** For a person's own words, until the model's first sign: nothing can stand in for it there. */
export const FIRST_WAIT_MS = 25_000;
/** After this long no more is left to the model in an answer: the rest must fit the function's 60 seconds. */
export const MODEL_TOTAL_MS = 35_000;

/** When an answer is closed whatever still runs: the function is stopped at 60 seconds. */
export const ANSWER_MS = 54_000;
/** No tool is started with less than this left (or than one wait for the model, where that is shorter). */
const START_MS = 3_000;
/** How often the wait looks whether a tool is still running. */
const TICK_MS = 250;

/** A tool call as it really ran on the server. */
export type Run = { done: boolean; output?: ToolAnswer; settled: Promise<unknown> };

export type Ended = { results: Result[]; /** The model's words came after the last tool. */ said: boolean; /** The model was left before it finished. */ cut: boolean; /** A tool did not answer in time. */ late: boolean };

export type AnswerDeps = {
  /** The model's part of the answer; null when there is none in it. */
  model: { stream: ReadableStream<UIMessageChunk>; /** Leaves the model: none of its calls starts any more. */ leave: () => void } | null;
  /** The calls that ran or run, by id. */
  runs: ReadonlyMap<string, Run>;
  /** Date.now() at which the answer is closed. */
  deadline: number;
  waitMs: number;
  /** The same until the model's first words or call in this answer. */
  firstWaitMs: number;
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

const words = (id: string, text: string): UIMessageChunk[] => [
  { type: "text-start", id },
  { type: "text-delta", id, delta: text },
  { type: "text-end", id },
];

export async function* answer(d: AnswerDeps): AsyncGenerator<UIMessageChunk> {
  const results: Result[] = [];
  let said = false;
  let cut = false;
  let late = false;
  const left = () => d.deadline - Date.now();
  if (!d.model) yield { type: "start" };
  else {
    const until = Date.now() + d.totalMs;
    /** The model's calls in order; not shown before they run. */
    const calls = new Map<string, { chunk: UIMessageChunk & { toolName: string }; shown: boolean; answered: boolean }>();
    const text = new Map<string, string>();
    let started = false;
    let inStep = false;
    let since = Date.now();
    let silent = true;
    const running = () => [...calls.keys()].some((id) => d.runs.get(id)?.done === false);
    const reader = d.model.stream.getReader();
    let next: Promise<ReadableStreamReadResult<UIMessageChunk>> | null = null;
    while (!cut) {
      next ??= reader.read();
      const busy = running();
      if (busy) since = Date.now();
      const ms = busy ? Math.min(TICK_MS, left()) : Math.min((silent ? d.firstWaitMs : d.waitMs) - (Date.now() - since), until - Date.now(), left());
      const read = await within(next, ms, d.signal).catch(() => null);
      for (const [id, c] of calls) {
        if (c.shown || c.answered || !d.runs.has(id)) continue;
        c.shown = true;
        yield c.chunk;
      }
      if (read === TIMED_OUT) {
        // A tool is running, or has only just started: the model is not what is waited for.
        if (running() && left() > 0 && !d.signal?.aborted) continue;
        cut = true;
        break;
      }
      next = null;
      if (read === null) {
        cut = true;
        break;
      }
      const { done, value: chunk } = read;
      if (done) break;
      since = Date.now();
      if (chunk.type.startsWith("text-") || chunk.type.startsWith("tool-")) silent = false;
      switch (chunk.type) {
        case "error":
        case "abort":
          cut = true;
          break;
        case "finish":
        case "tool-input-start":
        case "tool-input-delta":
          // The end is ours to write.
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
          calls.set(chunk.toolCallId, { chunk, shown: false, answered: false });
          break;
        case "tool-output-available":
        case "tool-output-error": {
          const c = calls.get(chunk.toolCallId);
          if (c && !c.shown) yield c.chunk;
          if (c) {
            c.shown = true;
            c.answered = true;
          }
          if (chunk.type === "tool-output-available") {
            results.push({ name: c?.chunk.toolName ?? "", output: chunk.output as ToolAnswer });
            said = false;
          }
          yield chunk;
          break;
        }
        default:
          if (chunk.type === "start") started = true;
          if (chunk.type === "start-step") inStep = true;
          if (chunk.type === "finish-step") inStep = false;
          yield chunk;
      }
    }
    if (cut) {
      d.model.leave();
      void reader.cancel().catch(() => {});
      // What already runs is waited for, so that it is not run again.
      const still = [...calls.keys()].flatMap((id) => (d.runs.get(id)?.done === false ? [d.runs.get(id)!.settled] : []));
      if (still.length > 0) await within(Promise.all(still), Math.max(0, left()), d.signal);
    }
    if (!started) yield { type: "start" };
    const step = async function* (chunks: Iterable<UIMessageChunk>) {
      if (!inStep) yield { type: "start-step" } as UIMessageChunk;
      inStep = true;
      yield* chunks;
    };
    for (const [id, t] of text) {
      const whole = wholeSentences(t);
      if (!whole) continue;
      yield* step(words(id, whole));
      said = true;
    }
    for (const [id, c] of calls) {
      if (c.answered) continue;
      const run = d.runs.get(id);
      if (!run) continue;
      if (!c.shown) yield* step([c.chunk]);
      if (run.output) {
        results.push({ name: c.chunk.toolName, output: run.output });
        said = false;
        yield* step([{ type: "tool-output-available", toolCallId: id, output: run.output }]);
      } else {
        late = !d.signal?.aborted;
        yield* step([{ type: "tool-output-error", toolCallId: id, errorText: "Stopped." }]);
      }
    }
    if (inStep) yield { type: "finish-step" };
  }

  for (let name = late ? null : d.next(results); name; name = d.next(results)) {
    if (left() < Math.min(START_MS, d.waitMs)) {
      late = true;
      break;
    }
    const toolCallId = `server-${crypto.randomUUID()}`;
    yield { type: "start-step" };
    yield { type: "tool-input-available", toolCallId, toolName: name, input: {} };
    const output = await within(d.call(name, toolCallId), left(), d.signal);
    if (output === TIMED_OUT) {
      late = !d.signal?.aborted;
      yield { type: "tool-output-error", toolCallId, errorText: "Stopped." };
      yield { type: "finish-step" };
      break;
    }
    results.push({ name, output });
    said = false;
    yield { type: "tool-output-available", toolCallId, output };
    yield { type: "finish-step" };
  }

  const last = d.end({ results, said, cut, late });
  if (last) {
    yield { type: "start-step" };
    yield* words("closing", last);
    yield { type: "finish-step" };
  }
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
