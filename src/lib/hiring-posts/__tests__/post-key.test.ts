// One form per post link. Ids and slugs are invented.
import { describe, expect, it } from "vitest";
import { postKey } from "../post-key.js";

const ID = "7000000000000000001";

describe("postKey", () => {
  it.each([
    `https://www.linkedin.com/posts/ada-quill_we-need-a-cto-activity-${ID}-AbCd?utm_source=share&rcm=ACo1`,
    `https://www.linkedin.com/posts/ada-quill_activity-${ID}-AbCd`,
    `http://linkedin.com/feed/update/urn:li:activity:${ID}/`,
    `https://uk.linkedin.com/feed/update/urn%3Ali%3Aactivity%3A${ID}?commentUrn=urn%3Ali%3Acomment%3A(activity%3A${ID}%2C7000000000000000009)#c`,
    `https://www.linkedin.com/feed/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A${ID}`,
  ])("reads the same LinkedIn post from %s", (url) => {
    expect(postKey(url)).toBe(postKey(`https://www.linkedin.com/feed/update/urn:li:activity:${ID}`));
  });

  it("reads the kind after an underscore too", () => {
    expect(postKey(`https://www.linkedin.com/posts/ada-quill_ugcPost-${ID}-AbCd`)).toBe(postKey(`https://www.linkedin.com/feed/update/urn:li:ugcPost:${ID}`));
  });

  it.each([
    ["https://x.com/adaquill/status/1900000000000000001", ["https://x.com/i/status/1900000000000000001?s=20&t=AbC", "https://twitter.com/i/web/status/1900000000000000001", "https://mobile.twitter.com/adaquill/status/1900000000000000001/photo/1", "https://twitter.com/adaquill/statuses/1900000000000000001"], "https://x.com/adaquill/status/1900000000000000002"],
    ["https://www.reddit.com/r/startups/comments/1abcde/need_a_cto/", ["https://old.reddit.com/r/startups/comments/1abcde/", "https://www.reddit.com/r/startups/comments/1ABCDE/need_a_cto/?share_id=z&utm_term=1", "https://redd.it/1abcde", "https://np.reddit.com/comments/1abcde", "https://www.reddit.com/gallery/1abcde"], "https://www.reddit.com/r/startups/comments/1abcde/need_a_cto/kxyz12/"],
    ["https://www.reddit.com/r/startups/comments/1abcde/hiring_thread/kxyz12/", ["https://www.reddit.com/r/startups/comments/1abcde/comment/kxyz12/?context=3", "https://www.reddit.com/r/startups/comments/1abcde/hiring_thread/?comment=kxyz12"], "https://www.reddit.com/r/startups/comments/1abcde/hiring_thread/kxyz13/"],
  ])("reads the same X or Reddit post from every link form of %s", (post, same, another) => {
    for (const url of same) expect(postKey(url)).toBe(postKey(post));
    expect(postKey(another)).not.toBe(postKey(post));
  });

  it("keeps apart two posts of a subreddit that is named comments", () => {
    const [a, b] = ["1abcde", "1abcdf"].map((id) => postKey(`https://www.reddit.com/r/comments/comments/${id}/need_a_cto/`));
    expect(a).not.toBe(b);
  });

  it("refuses a Reddit share link, which does not say which post it is", () => {
    expect(() => postKey("https://www.reddit.com/r/startups/s/AbCdEf1")).toThrow(/open it/);
  });

  it("compares LinkedIn ids of the same kind only", () => {
    const keys = ["activity", "share", "ugcPost"].map((kind) => postKey(`https://www.linkedin.com/feed/update/urn:li:${kind}:${ID}`));
    expect(new Set(keys).size).toBe(3);
  });

  it("drops tracking, fragment, host spelling and a closing slash, and keeps what names the post", () => {
    expect(postKey("https://WWW.board.example/item/?utm_campaign=x&b=2&id=41&fbclid=z#reply")).toBe(postKey("http://m.board.example/item?id=41&b=2"));
    expect(postKey("https://board.example/item?id=41")).not.toBe(postKey("https://board.example/item?id=42"));
  });

  it("is a SHA-256, so the link can't be read from it", () => {
    expect(postKey("https://board.example/p/1")).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(["ftp://board.example/1", "https://ada:secret@board.example/1", "not a link"])("refuses %s without repeating it", (url) => {
    expect(() => postKey(url)).toThrow(/link/);
    expect(() => postKey(url)).not.toThrow(/secret/);
  });

  it.each(["https://www.linkedin.com/feed/", "https://www.linkedin.com/search/results/content/?keywords=cto", "https://board.example/"])(
    "refuses %s, a page and not one post", (url) => expect(() => postKey(url)).toThrow(/one post/));
});
