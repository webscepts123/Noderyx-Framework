import { UNKNOWN } from "./javascript.js";

const PLACEHOLDER = /\{\{[^}]*\}\}/g;

function segments(path) {
  return path.replace(/^\/|\/$/g, "").split("/");
}

function segmentMatches(route, link) {
  if (route.startsWith(":") || route.includes(UNKNOWN) || link.includes(UNKNOWN)) return true;
  return route === link;
}

/** Whether a link in a view can reach a route. Placeholders match anything. */
export function routeMatches(route, link) {
  const pattern = segments(route);
  const target = segments(link.replace(PLACEHOLDER, UNKNOWN));
  if (pattern[0]?.startsWith(UNKNOWN)) {
    // `${prefix}/edit`: the prefix may hold several segments.
    const rest = pattern.slice(1);
    return target.length >= rest.length && rest.every((part, index) => segmentMatches(part, target[target.length - rest.length + index]));
  }
  return pattern.length === target.length && pattern.every((part, index) => segmentMatches(part, target[index]));
}

/** True when every request for `later` is already answered by `earlier`. */
export function shadows(earlier, later) {
  const first = segments(earlier);
  const second = segments(later);
  return first.length === second.length && !earlier.includes(UNKNOWN) && !later.includes(UNKNOWN)
    && first.every((part, index) => part.startsWith(":") || part === second[index]);
}
