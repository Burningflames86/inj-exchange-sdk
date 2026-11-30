import { describe, expect, it } from "bun:test";
import { EventEmitter } from "eventemitter3";
import { status } from "@grpc/grpc-js";

import {
  DEFAULT_RETRY_CONFIG,
  StreamManager,
} from "../../managers/StreamManager";
import {
  StreamDisconnectReason,
  StreamState,
  type StreamManagerRetryConfig,
} from "../../types/stream";

/** A stream that never touches the network: the test decides how it ends. */
class FakeStream extends EventEmitter {
  public cancelled = false;
  public destroyed = false;

  cancel() {
    this.cancelled = true;
  }

  destroy() {
    this.destroyed = true;
  }

  fail(code: status) {
    this.emit(
      "error",
      Object.assign(new Error(`stream failed with ${code}`), { code }),
    );
    this.emit("end");
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

/** A manager over fake streams, with delays short enough to keep the suite quick. */
const setup = (retryConfig: Partial<StreamManagerRetryConfig>) => {
  const streams: FakeStream[] = [];
  const disconnects: { willRetry: boolean; reason: StreamDisconnectReason }[] =
    [];
  const errors: { name?: string }[] = [];
  const retries: number[] = [];
  const connects: { isReconnect: boolean; attempt: number }[] = [];

  const manager = new StreamManager(
    () => {
      const stream = new FakeStream();
      streams.push(stream);
      return stream as never;
    },
    "/injective_derivative_exchange_rpc.InjectiveDerivativeExchangeRPC/StreamOrderbookV2",
    { initialDelayMs: 1, maxDelayMs: 4, stableConnectionMs: 0, ...retryConfig },
  );

  manager.on("disconnect", (event) => disconnects.push(event as never));
  manager.on("error", (error) => errors.push(error as never));
  manager.on("retry", (event) =>
    retries.push((event as { delayMs: number }).delayMs),
  );
  manager.on("connect", (event) => connects.push(event as never));

  return { manager, streams, disconnects, errors, retries, connects };
};

describe("StreamManager retry policy", () => {
  it("retries a clean end up to maxAttempts, then reports MAX_RETRIES and stops", async () => {
    const { manager, streams, errors } = setup({ maxAttempts: 2 });

    manager.start();
    for (let i = 0; i < 3; i++) {
      streams.at(-1)!.emit("end");
      await settle();
    }
    await settle();

    // the first start plus two retries, and no third
    expect(streams).toHaveLength(3);
    expect(errors.map((error) => error.name)).toContain("MAX_RETRIES");
  });

  it("does not retry when retries are disabled", async () => {
    const { manager, streams, disconnects } = setup({ enabled: false });

    manager.start();
    streams[0]!.emit("end");
    await settle();

    expect(streams).toHaveLength(1);
    expect(disconnects.at(-1)?.willRetry).toBe(false);
    expect(disconnects.at(-1)?.reason).toBe(StreamDisconnectReason.StreamEnded);
  });

  it("does not retry an error the chain will repeat", async () => {
    const { manager, streams, disconnects } = setup({ maxAttempts: 5 });

    manager.start();
    streams[0]!.fail(status.INVALID_ARGUMENT);
    await settle();

    expect(streams).toHaveLength(1);
    expect(disconnects.at(-1)?.reason).toBe(StreamDisconnectReason.StreamError);
    expect(disconnects.at(-1)?.willRetry).toBe(false);
  });

  it("backs off exponentially and caps at maxDelayMs", async () => {
    const { manager, streams, retries } = setup({
      maxAttempts: 3,
      initialDelayMs: 8,
      backoffMultiplier: 3,
      maxDelayMs: 20,
    });

    manager.start();
    for (let i = 0; i < 3; i++) {
      streams.at(-1)!.emit("end");
      await settle();
    }

    expect(retries).toEqual([8, 20, 20]);
  });

  it("retries with defaults when only a delay is overridden", async () => {
    const { manager, streams, connects, retries } = setup({ maxAttempts: 1 });

    manager.start();
    streams[0]!.emit("data", { ok: true });
    await settle();
    streams[0]!.emit("end");
    await settle();
    // data on the replacement stream is what marks the connection re-established
    streams[1]!.emit("data", { ok: true });
    await settle();

    // enabled defaults to true, so the end produced a retry and a reconnected stream
    expect(retries).toHaveLength(1);
    expect(streams).toHaveLength(2);
    expect(connects.at(-1)).toMatchObject({ isReconnect: true });
  });

  it("reports max-retries as the reason once the budget is spent", async () => {
    const { manager, streams, disconnects } = setup({ maxAttempts: 1 });

    manager.start();
    for (let i = 0; i < 2; i++) {
      streams.at(-1)!.emit("end");
      await settle();
    }

    expect(disconnects.at(-1)).toMatchObject({
      reason: StreamDisconnectReason.MaxRetries,
      willRetry: false,
    });
  });

  it("is finished once retries are spent: start() refuses and stop() is a no-op", async () => {
    const { manager, streams } = setup({ maxAttempts: 1 });

    manager.start();
    for (let i = 0; i < 2; i++) {
      streams.at(-1)!.emit("end");
      await settle();
    }

    expect(manager.state).toBe(StreamState.Failed);
    expect(() => manager.start()).toThrow(/used up its retries/);
    expect(streams).toHaveLength(2);

    manager.stop();
    expect(manager.state).toBe(StreamState.Failed);
    expect(() => manager.start()).toThrow(/used up its retries/);
  });

  it("hands the whole budget back as soon as a message arrives", async () => {
    // one message proves the subscription works, so a stream that delivers data
    // and drops is never on its last legs
    const { manager, streams, retries } = setup({
      maxAttempts: 1,
      stableConnectionMs: 10_000,
    });

    manager.start();
    for (let i = 0; i < 4; i++) {
      const stream = streams.at(-1)!;
      stream.emit("data", { ok: true });
      stream.emit("end");
      await settle();
    }

    // four drops, and every one of them was retried: the counter never ran out
    expect(retries).toHaveLength(4);
    expect(streams).toHaveLength(5);
    expect(manager.state).not.toBe(StreamState.Failed);
  });
});

describe("DEFAULT_RETRY_CONFIG", () => {
  it("is what a caller gets by passing nothing, and cannot be edited", () => {
    expect(DEFAULT_RETRY_CONFIG).toEqual({
      enabled: true,
      maxAttempts: 5,
      initialDelayMs: 1000,
      maxDelayMs: 30000,
      backoffMultiplier: 2,
      stableConnectionMs: 5000,
    });
    expect(Object.isFrozen(DEFAULT_RETRY_CONFIG)).toBe(true);
  });
});
