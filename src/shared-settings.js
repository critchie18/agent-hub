/**
 * GH-349: settings kept in the hub's shared database instead of one computer's config.json, so a
 * change through the API (hub config set, or the hub_settings_set MCP tool, locally or on the online
 * hub) reaches every computer at once. Stored in settings/shared as { values: { "<key>": value },
 * changed: { "<key>": { by, askedBy, at, viaMcp } } }; every change also adds a settingChanges
 * document with the old and new value, so any change can be looked up and undone.
 */

export const SHARED_SETTINGS_DOC = 'shared';

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * The config with shared values laid over it ({ "workflows.list": x } -> config.workflows.list = x).
 * A shared value wins over the same key in config.json, so every computer behaves the same.
 */
export function mergeShared(config, values) {
  const out = isPlainObject(config) ? structuredClone(config) : {};
  for (const [key, value] of Object.entries(values || {})) {
    if (value === undefined || value === null) continue;
    const parts = key.split('.');
    let node = out;
    for (const part of parts.slice(0, -1)) {
      if (!isPlainObject(node[part])) node[part] = {};
      node = node[part];
    }
    node[parts.at(-1)] = structuredClone(value);
  }
  return out;
}
