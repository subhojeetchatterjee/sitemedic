import { slugify } from "./slug.mjs";

export function postUrl(title) {
  return `/posts/${slugify(title)}`;
}
