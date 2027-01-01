import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { initLibrarySchema } from "../../src/server/vault/internal/schema.js";
import {
  decideCandidate,
  followSources,
  inspectCreators,
  parseXFollowing,
  saveCandidates,
  saveFollowScan,
} from "../../src/server/vault/internal/creator-discovery.js";

it("recognizes public X artists, preserves long IDs and creates a stable X source only after approval", () => {
  const id = "1234567890123456789";
  const row = {
    rest_id: id,
    core: { screen_name: "Studio_A", name: "A" },
    profile_bio: { description: "イラスト" },
    tweet_counts: { media_tweets: 4 },
  };
  const lines = [
    row,
    row,
    { ...row, rest_id: "4", privacy: { protected: true } },
    { ...row, rest_id: "5", profile_bio: { description: "music" } },
    { ...row, rest_id: "6", tweet_counts: { media_tweets: 0 } },
  ];
  const entries = parseXFollowing(lines.map((user) => JSON.stringify([6, null, user])).join("\n"));
  expect(entries).toEqual([{ provider: "x", id, name: "A", alias: "@studio_a" }]);
  const db = new Database(":memory:");
  try {
    initLibrarySchema(db);
    saveCandidates(db, entries);
    expect(db.prepare("SELECT * FROM creators").all()).toHaveLength(0);
    decideCandidate(db, { provider: "x", externalId: id });
    expect(
      db.prepare("SELECT provider,tag,subscribed FROM creator_sources JOIN creators ON creator_id=id").get(),
    ).toEqual({ provider: "x", tag: "https://x.com/i/user/" + id, subscribed: 1 });
    expect(inspectCreators(db).candidates).toEqual([]);
  } finally {
    db.close();
  }
});

it("attributes shared discoveries once per subscribed artist, replaces scans and respects ignores", () => {
  const db = new Database(":memory:");
  try {
    initLibrarySchema(db);
    const candidate = { provider: "pixiv", id: "42", name: "C", alias: "" } as const;
    for (const id of ["1", "2"]) {
      db.prepare("INSERT INTO creators(id,name,subscribed) VALUES(?,?,1)").run(id, "seed" + id);
      db.prepare("INSERT INTO creator_sources(creator_id,provider,tag) VALUES(?,'pixiv',?)").run(id, id);
      saveFollowScan(db, { creatorId: id, provider: "pixiv", tag: id }, [
        candidate,
        candidate,
        { ...candidate, id: "1" },
      ]);
    }
    expect(inspectCreators(db).candidates).toEqual([{ ...candidate, suggested: 1, via: ["seed1", "seed2"] }]);
    saveFollowScan(db, { creatorId: "1", provider: "pixiv", tag: "1" }, []);
    expect(inspectCreators(db).candidates[0].via).toEqual(["seed2"]);
    decideCandidate(db, { provider: "pixiv", externalId: "42", dismiss: true });
    saveFollowScan(db, { creatorId: "1", provider: "pixiv", tag: "1" }, [candidate]);
    expect(inspectCreators(db).candidates).toEqual([]);
    db.exec("UPDATE creators SET subscribed=0 WHERE id='2'");
    decideCandidate(db, { provider: "pixiv", externalId: "42", restore: true });
    expect(inspectCreators(db).candidates[0].via).toEqual(["seed1"]);
  } finally {
    db.close();
  }
});

it("discovers linked profiles, retains the last good scan on errors and keeps direct imports after unfollow", () => {
  const db = new Database(":memory:");
  try {
    initLibrarySchema(db);
    db.exec("INSERT INTO creators(id,name,subscribed) VALUES('seed','A',1)");
    db.prepare("INSERT INTO creator_remote(creator_id,urls) VALUES('seed',?)").run(
      JSON.stringify([
        "https://www.pixiv.net/users/7",
        "https://www.pixiv.net/users/7/illustrations",
        "https://twitter.com/seed",
        "https://example.org",
      ]),
    );
    expect(
      followSources(db)
        .map((s) => s.tag)
        .sort(),
    ).toEqual(["7", "https://x.com/seed"]);
    const source = { creatorId: "seed", provider: "pixiv", tag: "7" } as const;
    const candidate = { provider: "pixiv", id: "42", name: "C", alias: "" } as const;
    saveFollowScan(db, source, [candidate]);
    saveFollowScan(db, source, null);
    expect(inspectCreators(db).candidates[0].via).toEqual(["A"]);
    saveCandidates(db, [candidate]);
    saveFollowScan(db, source, []);
    expect(inspectCreators(db).candidates).toEqual([candidate]);
  } finally {
    db.close();
  }
});
