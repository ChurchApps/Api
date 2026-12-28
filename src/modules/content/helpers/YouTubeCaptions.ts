import { decodeEntities } from "../../../shared/helpers/HtmlEntities.js";

interface CaptionTrack { vssId?: string; baseUrl?: string }

// Reads a video's caption text from the public watch page.
export class YouTubeCaptions {
  static async load(videoId: string, lang = "en"): Promise<string[]> {
    const page = await this.fetchText(`https://youtube.com/watch?v=${encodeURIComponent(videoId)}`);
    const match = /"captionTracks":(\[.*?\])/.exec(page);
    if (!match) throw new Error(`Could not find captions for video: ${videoId}`);

    // Written captions first, then auto-generated ("a."), then a regional variant.
    const tracks = JSON.parse(match[1]) as CaptionTrack[];
    const track = tracks.find((t) => t.vssId === `.${lang}`) || tracks.find((t) => t.vssId === `a.${lang}`) || tracks.find((t) => t.vssId?.includes(`.${lang}`));
    if (!track?.baseUrl) throw new Error(`Could not find ${lang} captions for ${videoId}`);
    return this.parse(await this.fetchText(track.baseUrl));
  }

  static parse(transcript: string): string[] {
    return transcript
      .split("</text>")
      .filter((line) => line.includes("<text"))
      .map((line) => {
        // Caption text is escaped twice: once as HTML and once more as XML.
        const text = line.slice(line.indexOf(">", line.indexOf("<text")) + 1).replace(/&amp;/gi, "&");
        return decodeEntities(text).replace(/&nbsp;/g, " ").replace(/<\/?[a-z][^>]*>/gi, "");
      });
  }

  private static async fetchText(url: string): Promise<string> {
    return (await fetch(url)).text();
  }
}
