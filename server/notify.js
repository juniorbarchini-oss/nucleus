// Messages to a Discord channel, through a webhook that a person pasted in Settings. Its address is a
// secret: it is never shown again nor written in the log.
import { Problem } from './errors.js';

const ADDRESS = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;

export function makeNotify({ store, send = fetch }) {
  const load = () => store.read('notify', {});
  async function post(address, content) {
    let answer;
    try {
      answer = await send(address, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'Nucleus', content: content.slice(0, 1900), allowed_mentions: { parse: [] } }),
      });
    } catch {
      throw new Problem(503, 'Discord does not answer.');
    }
    if (!answer.ok) throw new Problem(502, [401, 404].includes(answer.status) ? 'Discord no longer has that webhook.' : `Discord answered with an error (${answer.status}).`);
  }
  return {
    state: () => ({ discord: Boolean(load().discord) }),
    // It is tried before it is kept.
    async set({ discord } = {}) {
      if (typeof discord !== 'string' || !ADDRESS.test(discord.trim())) throw new Problem(400, 'That is not the address of a Discord webhook.');
      await post(discord.trim(), 'Nucleus will send its notices here.');
      store.write('notify', { discord: discord.trim() });
      return this.state();
    },
    forget() {
      store.write('notify', {});
      return this.state();
    },
    async test() {
      const { discord } = load();
      if (!discord) throw new Problem(409, 'There is no Discord webhook yet.');
      await post(discord, 'This is a test from Nucleus.');
      return { ok: true };
    },
    // Whether it was said. Without a webhook there is nobody to tell.
    async tell(content) {
      const { discord } = load();
      if (!discord) return false;
      try {
        await post(discord, content);
        return true;
      } catch (e) {
        console.error(e.message);
        return false;
      }
    },
  };
}
