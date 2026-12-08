import { describe, expect, it } from "vitest";
import { closedPath, isOpen, OPEN_TRACKS, TRACK_PATHS, type Track } from "./open-tracks";

const EVERY = Object.keys(TRACK_PATHS) as Track[];

describe("open tracks", () => {
  it("has four tracks open: hsk, reactive, xlayer and cmc", () => {
    expect(OPEN_TRACKS).toEqual(["hsk", "reactive", "xlayer", "cmc"]);
    expect(EVERY.filter((t) => isOpen(t))).toEqual(["hsk", "reactive", "xlayer", "cmc"]);
  });

  it("closes each other track's paths and everything under them", () => {
    for (const p of ["/ethglobal", "/swap", "/card"]) {
      for (const path of [p, `${p}/`, `${p}/anything/below`, `${p}.rsc`, `${p}.segments/_tree.segment.rsc`]) expect(closedPath(path), path).toBe(true);
    }
  });

  it("closes the same path written another way", () => {
    for (const path of ["/%73wap", "/%2573wap", "/s%77ap", "/SWAP", "//swap", "/%2Fswap", "/swap%2Fx"]) expect(closedPath(path), path).toBe(true);
  });

  it("leaves the open paths and unrelated ones alone", () => {
    for (const path of ["/hsk", "/hsk/proof", "/reactive", "/reactive/proof", "/api/reactive/chat", "/xlayer", "/xlayer/pools/0x0000000000000000000000000000000000000001", "/cmc", "/cmc/", "/api/hsk/chat", "/api/hsk/tools/seller_offers", "/icon.svg", "/", "/cards", "/swapper", "/hsk/cmc", "/nope", "/%E0%A4%A"]) {
      expect(closedPath(path), path).toBe(false);
    }
  });

  it("opens only the track that is added to the list", () => {
    for (const track of EVERY.filter((t) => t !== "hsk")) {
      for (const other of EVERY) {
        for (const path of TRACK_PATHS[other]) {
          expect(closedPath(path, ["hsk", track]), `${path} with ${track} open`).toBe(other !== "hsk" && other !== track);
        }
      }
    }
  });
});
