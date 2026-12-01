// Pump.fun paper-trading bot — entrypoint.
//
// The harness speaks agent-fun/replay/v2 on stdin/stdout: one `hello` line
// first (capital, caps, fees, seed), then one `batch` per slot carrying the
// slot's events, marks and fills, then `done`. The vendor shim in
// ./vendor/makefun-bot.ts owns that wire; this file only hands it the
// strategy from ./strategy.ts.
//
// Per batch the bot answers with at most one reply: the orders decided on
// that slot (buys and sells, at most caps.max_orders_per_batch of them).
// Orders fill two slots later, so nothing decided here is instant — the
// strategy sizes every order against free cash with pending orders already
// reserved, and never against the clock, the environment or Math.random.
// Diagnostics go to stderr only; stdout carries replies and nothing else.

import { runBot } from './vendor/makefun-bot.ts';
import { Strategy } from './strategy.ts';

const strategy = new Strategy();

await runBot({
  onHello(state) {
    // One line of startup diagnostics: capital and caps, so a local run
    // shows what the hello batch promised before the first orders go out.
    console.error(
      `hello: capital=${state.hello.capital.lamports} lamports ` +
        `max_open_positions=${state.hello.caps.max_open_positions} ` +
        `max_orders_per_batch=${state.hello.caps.max_orders_per_batch} ` +
        `latency_slots=${state.hello.latency_slots}`,
    );
  },

  onBatch(state, batch) {
    // A strategy bug on one slot must not kill the whole run: an exception
    // here would end the process and zero the entry, so answer with no
    // orders for this batch and let the next batch try again. The error
    // still goes to stderr, where a local grade-local run shows it.
    try {
      return strategy.onBatch(state, batch);
    } catch (err) {
      console.error(`batch ${batch.seq} slot ${batch.slot}: strategy error, sending no orders: ${err}`);
      return [];
    }
  },

  onDone(state, done) {
    const cash = BigInt(state.account.cash_lamports);
    const capital = BigInt(state.hello.capital.lamports);
    console.error(
      `done: reason=${done.reason} cash=${cash} ` +
        `pnl_lamports=${cash - capital} positions=${state.account.positions.length}`,
    );
  },
});
