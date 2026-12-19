/**
 * An item's name, as it is stored: without stray spaces.
 * @param {string} name
 */
export function cleanName(name) {
  return name.trim().replace(/\s+/g, ' ');
}
