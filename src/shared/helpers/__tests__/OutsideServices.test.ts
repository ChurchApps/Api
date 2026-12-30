import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Every outside service the server's code talks to, by address, with the name it has on our public Data Security page. */
const OUTSIDE_SERVICES: Record<string, string> = {
  "openrouter.ai": "OpenRouter",
  "api.openai.com": "OpenAI",
  "api.hubapi.com": "HubSpot",
  "exp.host": "Expo",
  "www.googleapis.com": "Google",
  "analyticsdata.googleapis.com": "Google",
  "oauth2.googleapis.com": "Google",
  "accounts.google.com": "Google",
  "www.google.com": "Google",
  "drive.google.com": "Google Drive",
  "drive.usercontent.google.com": "Google Drive",
  "graph.microsoft.com": "OneDrive",
  "login.microsoftonline.com": "Microsoft",
  "api.dropboxapi.com": "Dropbox",
  "content.dropboxapi.com": "Dropbox",
  "nominatim.openstreetmap.org": "OpenStreetMap",
  "api-m.paypal.com": "PayPal",
  "api-m.sandbox.paypal.com": "PayPal",
  "api.paystack.co": "Paystack",
  "api.pawapay.io": "PawaPay",
  "api.sandbox.pawapay.io": "PawaPay",
  "lotusconsulting.transactiongateway.com": "Kingdom Funding",
  "api.epaymints.com": "ePayMints",
  "sandbox.epaymints.com": "ePayMints"
};

/** Addresses that never receive anything about a church or a person: our own sites, links, and public song, Bible, photo, and exchange rate lookups. */
const HARMLESS_ADDRESSES = [
  "admin.b1.church",
  "admin.staging.b1.church",
  "churchapps.org",
  "api.churchapps.org",
  "contentapi.churchapps.org",
  "support.churchapps.org",
  "lessons.church",
  "api.lessons.church",
  "admin.freeplay.church",
  "freeshow.app",
  "worshipcommons.org",
  "larryholdermusic.org",
  "api.praisecharts.com",
  "songselect.ccli.com",
  "musicbrainz.org",
  "coverartarchive.org",
  "genius.com",
  "hymnary.org",
  "open.spotify.com",
  "music.apple.com",
  "www.itunes.com",
  "youtube.com",
  "www.youtube.com",
  "player.vimeo.com",
  "api.vimeo.com",
  "api.youversion.com",
  "api.scripture.api.bible",
  "api.pexels.com",
  "api.frankfurter.dev",
  "api.github.com",
  "github.com",
  "raw.githubusercontent.com",
  "creativecommons.org",
  "docs.expo.dev",
  "json-schema.org",
  "modelcontextprotocol.io",
  "nominatim.org",
  "example.com",
  "api.example.com",
  "cdn.example"
];

describe("outside services", () => {
  const src = join(import.meta.dirname, "../../..");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.includes("__tests__"));

  it("knows every address in the code", () => {
    const known = new Set([...Object.keys(OUTSIDE_SERVICES), ...HARMLESS_ADDRESSES]);
    const unknown = new Set(files.flatMap((f) => [...readFileSync(join(src, f), "utf8").matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)].map((m) => m[1]).filter((host) => !known.has(host)).map((host) => `${host} (${f})`)));
    assert.deepEqual([...unknown], [], "Add a new outside service to this test, and to the public Data Security page if it can receive anything about a church or a person");
  });
});
