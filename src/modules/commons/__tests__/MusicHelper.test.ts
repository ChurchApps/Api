import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MusicHelper } from "../helpers/MusicHelper.js";

// Minimal format-0 SMF: one track, one note-on/note-off pair per pitch.
function midi(pitches: number[]): Buffer {
  const events: number[] = [];
  for (const n of pitches) events.push(0x00, 0x90, n, 0x40, 0x60, 0x80, n, 0x00);
  events.push(0x00, 0xff, 0x2f, 0x00);
  const track = Buffer.from(events);
  const head = Buffer.alloc(14);
  head.write("MThd", 0, "latin1");
  head.writeUInt32BE(6, 4);
  head.writeUInt16BE(0, 8); // format 0
  head.writeUInt16BE(1, 10); // one track
  head.writeUInt16BE(480, 12); // ticks per beat
  const chunk = Buffer.alloc(8);
  chunk.write("MTrk", 0, "latin1");
  chunk.writeUInt32BE(track.length, 4);
  return Buffer.concat([head, chunk, track]);
}

const C_MAJOR_SCALE = [
  60, 62, 64, 65, 67, 69, 71, 72
];
const transpose = (pitches: number[], semis: number) => pitches.map((n) => n + semis);

describe("MusicHelper.pitchClasses", () => {
  it("counts note-ons per pitch class and ignores note-offs and meta events", () => {
    assert.deepEqual(MusicHelper.pitchClasses(midi(C_MAJOR_SCALE)), [
      2, 0, 1, 0, 1, 1, 0, 1, 0, 1, 0, 1
    ]);
  });

  it("returns an empty histogram for bytes that are not a MIDI file", () => {
    assert.deepEqual(MusicHelper.pitchClasses(Buffer.from("X:1\nK:G\n")), new Array(12).fill(0));
  });
});

describe("MusicHelper.pitchClasses crafted input", () => {
  it("terminates on an over-long variable-length meta size", () => {
    const events = [
      0x00, 0xff, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f, 0x00, 0x90, 60, 0x40
    ];
    const track = Buffer.from(events);
    const head = Buffer.alloc(14);
    head.write("MThd", 0, "latin1");
    head.writeUInt32BE(6, 4);
    head.writeUInt16BE(1, 10);
    const chunk = Buffer.alloc(8);
    chunk.write("MTrk", 0, "latin1");
    chunk.writeUInt32BE(track.length, 4);
    assert.equal(MusicHelper.pitchClasses(Buffer.concat([head, chunk, track])).length, 12);
  });
});

describe("MusicHelper.midiKeyRoot", () => {
  it("estimates the tonic of a scale", () => {
    assert.equal(MusicHelper.midiKeyRoot(midi(C_MAJOR_SCALE)), "C");
  });

  it("follows a transposition", () => {
    assert.equal(MusicHelper.midiKeyRoot(midi(transpose(C_MAJOR_SCALE, 3))), "Eb");
    assert.equal(MusicHelper.midiKeyRoot(midi(transpose(C_MAJOR_SCALE, 7))), "G");
  });

  it("declines to guess from too few notes or unreadable bytes", () => {
    assert.equal(MusicHelper.midiKeyRoot(midi([60, 62, 64])), "");
    assert.equal(MusicHelper.midiKeyRoot(Buffer.from("not a midi file")), "");
    assert.equal(MusicHelper.midiKeyRoot(Buffer.alloc(0)), "");
  });
});

describe("MusicHelper key roots", () => {
  it("reads the ABC K: header, including a mode suffix", () => {
    assert.equal(MusicHelper.abcKeyRoot("X:1\nT:Hymn\nM:4/4\nK:Eb\nCDEF|"), "Eb");
    assert.equal(MusicHelper.abcKeyRoot("X:1\nK:F#min\n"), "F#");
    assert.equal(MusicHelper.abcKeyRoot("X:1\nM:3/4\n"), "");
  });

  it("reads the ChordPro {key:} directive", () => {
    assert.equal(MusicHelper.chordProKeyRoot("{title: Hymn}\n{key: Bb}\n\nVerse 1\n[Bb]Sing"), "Bb");
    assert.equal(MusicHelper.chordProKeyRoot("Verse 1\n[G]Sing"), "");
  });

  it("strips the mode off a stated key", () => {
    assert.equal(MusicHelper.keyRoot(" Ebm "), "Eb");
    assert.equal(MusicHelper.keyRoot("F#m7"), "F#");
    assert.equal(MusicHelper.keyRoot(""), "");
  });

  it("compares roots enharmonically", () => {
    assert.equal(MusicHelper.sameRoot("D#", "Eb"), true);
    assert.equal(MusicHelper.sameRoot("Gm", "G"), true);
    assert.equal(MusicHelper.sameRoot("D", "Eb"), false);
    assert.equal(MusicHelper.sameRoot("", "C"), false);
  });
});
