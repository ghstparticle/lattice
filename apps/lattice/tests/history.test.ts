import { expect, test } from "bun:test";
import { asRestore, commitUrl } from "../src/frontend/history";

function fakeHistory(start: string) {
  const entries = [start];
  let index = 0;
  return {
    entries,
    get current() {
      return new URL(entries[index]!);
    },
    pushState(_state: unknown, _title: string, url?: string | URL | null) {
      entries.splice(index + 1, Infinity, String(url));
      index = entries.length - 1;
    },
    replaceState(_state: unknown, _title: string, url?: string | URL | null) {
      entries[index] = String(url);
    },
  };
}

function write(history: ReturnType<typeof fakeHistory>, params: Record<string, string | null>) {
  const next = history.current;
  for (const [key, value] of Object.entries(params)) {
    if (value == null) next.searchParams.delete(key);
    else next.searchParams.set(key, value);
  }
  return commitUrl(history, history.current, next);
}

test("a direct Data link lands as one history entry", () => {
  const history = fakeHistory("http://127.0.0.1/?view=datalab");
  // Page load: the overview writes its URL first (dropping view), then Data adds it back.
  asRestore(() => {
    write(history, { view: null, depth: "1" });
    write(history, { view: "datalab" });
  });
  expect(history.entries).toEqual(["http://127.0.0.1/?depth=1&view=datalab"]);
});

test("navigation by the reader pushes; filter changes replace", () => {
  const history = fakeHistory("http://127.0.0.1/?depth=1");
  expect(write(history, { note: "a" })).toBe("push");
  expect(write(history, { depth: "2" })).toBe("replace");
  expect(write(history, { depth: "2" })).toBe("none");
  expect(write(history, { view: "datalab" })).toBe("push");
  expect(history.entries).toHaveLength(3);
});

test("a restore never pushes, even when nested, and the flag clears on error", () => {
  const history = fakeHistory("http://127.0.0.1/");
  asRestore(() => asRestore(() => write(history, { note: "a" })));
  expect(history.entries).toHaveLength(1);
  expect(() => asRestore(() => { throw new Error("boom"); })).toThrow("boom");
  expect(write(history, { note: "b" })).toBe("push");
});

test("page keys: endpoints and folder push; route rank, Data row and origin replace", () => {
  const history = fakeHistory("http://127.0.0.1/?view=path");
  expect(write(history, { from: "a" })).toBe("push");
  expect(write(history, { to: "b" })).toBe("push");
  expect(write(history, { route: "2" })).toBe("replace");
  expect(write(history, { view: "datalab", from: null, to: null, route: null })).toBe("push");
  expect(write(history, { row: "c" })).toBe("replace");
  expect(write(history, { folder: "notes" })).toBe("push");
  expect(write(history, { view: "reader", origin: "datalab", folder: null, row: null })).toBe("push");
  expect(write(history, { origin: "bridges" })).toBe("replace");
  expect(history.entries).toHaveLength(6);
});

test("a live graph reload re-applying seeds, note and page state adds no history entry", () => {
  const history = fakeHistory("http://127.0.0.1/?seed=a,b&view=reader&note=a");
  // The reload path runs inside asRestore: seeding, the overview and the page all write.
  asRestore(() => {
    write(history, { seed: "a,b", depth: "2" });
    write(history, { note: null, view: null });
    write(history, { view: "reader", note: "a" });
  });
  expect(history.entries).toEqual(["http://127.0.0.1/?seed=a%2Cb&depth=2&view=reader&note=a"]);
});
