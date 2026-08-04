/** Timestamped console logger — journald/pm2 friendly, no dependency. */

const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

export const logger = {
  info: (...a) => console.log(`${ts()} INFO `, ...a),
  warn: (...a) => console.warn(`${ts()} WARN `, ...a),
  error: (...a) => console.error(`${ts()} ERROR`, ...a),
  hit: (...a) => console.log(`${ts()} HIT  `, ...a),
};
