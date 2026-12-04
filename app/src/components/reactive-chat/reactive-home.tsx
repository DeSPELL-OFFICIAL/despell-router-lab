"use client";

import { useEffect } from "react";
import { LiveProvider } from "@/components/reactive/live";
import { ReactiveApp } from "@/components/reactive/reactive-app";
import { WatchBar } from "@/components/reactive/watch-bar";
import panel from "@/components/reactive/reactive.module.css";
import { PLATFORM, REHEARSAL } from "@/lib/reactive/deployment";
import { buttonsTarget } from "./buttons-link";
import { ReactiveChat } from "./reactive-chat";
import styles from "./reactive-chat.module.css";
import "@/components/landing/landing.css";

/*
  /reactive is the chat, one screen. The button page (swap, My pool, the pools board) lives at /reactive/buttons, linked
  from the page's head; the old ways into it, /reactive#pool and ?view=buttons, are sent there.
*/

export function ReactiveHome() {
  useEffect(() => {
    const go = () => {
      const to = buttonsTarget(window.location.search, window.location.hash);
      if (to) window.location.replace(to);
    };
    go();
    window.addEventListener("hashchange", go);
    return () => window.removeEventListener("hashchange", go);
  }, []);
  // Not deployed: the button page says so, and there is nothing for the chat to read.
  if (!PLATFORM) return <ReactiveApp />;
  return (
    <LiveProvider platform={PLATFORM}>
      <div className={`${panel.app} ${styles.screen}`}>
        {REHEARSAL ? (
          <p className={panel.watch} data-tone="warn" data-row="rehearsal">
            <span className={panel.sim}>Simulated</span> {REHEARSAL}
          </p>
        ) : null}
        <WatchBar />
        <ReactiveChat />
      </div>
    </LiveProvider>
  );
}
