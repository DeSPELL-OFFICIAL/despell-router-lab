import type { ReactNode } from "react";

/*
  A chat's first screen: one line, the input, and a few things a person would
  type. Picking a line hands back exactly its words; the page sends them the
  same way as typed ones, so this adds no power of its own.
*/

export type LandingPrompt = { text: string; /** Short mark before the line, e.g. a token symbol. */ mark: string; /** Drawn in the mark's place. */ logo?: ReactNode };

/** The lines themselves, for a first screen or wherever a chat offers the person ways on. */
export function PromptList({ prompts, onPick, disabled = false }: { prompts: readonly LandingPrompt[]; onPick: (text: string) => void; disabled?: boolean }) {
  return (
    <ul className="landing-prompts">
      {prompts.map((p) => (
        <li key={p.text}>
          <button type="button" className="landing-prompt" data-prompt={p.mark} disabled={disabled} onClick={() => onPick(p.text)}>
            {p.logo ? (
              <span className="landing-logo" aria-hidden="true">
                {p.logo}
              </span>
            ) : (
              <span className="landing-token" aria-hidden="true">
                {p.mark}
              </span>
            )}
            <span className="landing-text">{p.text}</span>
            <span className="landing-arrow" aria-hidden="true">
              ↖
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function ChatLanding({
  hero,
  prompts,
  onPick,
  disabled = false,
  children,
}: {
  hero: string;
  prompts: readonly LandingPrompt[];
  onPick: (text: string) => void;
  disabled?: boolean;
  /** The page's own input. */
  children: ReactNode;
}) {
  return (
    <section className="landing" aria-label="Start a chat">
      <span className="landing-mark" aria-hidden="true" />
      <h1 className="landing-hero">{hero}</h1>
      {children}
      <PromptList prompts={prompts} onPick={onPick} disabled={disabled} />
    </section>
  );
}
