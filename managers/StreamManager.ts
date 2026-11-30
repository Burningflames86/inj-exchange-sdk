import { EventEmitter } from "eventemitter3";
import {
  StreamManagerRetryConfig,
  StreamDisconnectReason,
  StreamState,
  EventTypes,
} from "../types/stream";
import {
  ClientReadableStream,
  ServerErrorResponse,
  status,
} from "@grpc/grpc-js";
import { getServiceAndMethodFromPath } from "../utils/helper";

/**
 * What a stream client applies when the caller passes no retryConfig, exported
 * so a caller can read the policy instead of inferring it from the docs. Frozen
 * because a spread of it should never be able to change it for everyone else.
 */
export const DEFAULT_RETRY_CONFIG: Readonly<StreamManagerRetryConfig> =
  Object.freeze({
    enabled: true,
    maxAttempts: 5,
    maxDelayMs: 30000,
    backoffMultiplier: 2,
    initialDelayMs: 1000,
    stableConnectionMs: 5000,
  });

function ifRetryableError(code: status | undefined): boolean {
  switch (code) {
    case status.UNAVAILABLE:
    case status.DEADLINE_EXCEEDED:
    case status.RESOURCE_EXHAUSTED:
    case status.UNKNOWN:
    case status.INTERNAL:
    case status.DATA_LOSS:
    case status.ABORTED:
      return true;
    default:
      return false;
  }
}

export class StreamManager<StreamResponse> extends EventEmitter<
  EventTypes<StreamResponse>
> {
  private streamFactory: () => ClientReadableStream<StreamResponse>;
  private subscription: ClientReadableStream<StreamResponse> | null = null;
  private currentState: StreamState = StreamState.Idle;
  private retryConfig: StreamManagerRetryConfig;
  private streamError: ServerErrorResponse | null = null;
  private retryAttempts: number = 0;
  private reconnectionTimeout: NodeJS.Timeout | null = null;
  private stableConnectionTimeout: NodeJS.Timeout | null = null;
  private path: string;
  // private serviceName: string;
  // private methodName: string;
  constructor(
    streamFactory: () => ClientReadableStream<StreamResponse>,
    path: string,
    retryConfig?: Partial<StreamManagerRetryConfig>,
  ) {
    super();
    this.streamFactory = streamFactory;
    this.path = path;
    this.retryConfig = { ...DEFAULT_RETRY_CONFIG, ...retryConfig };
  }

  /** Where the stream is in its lifecycle; `Failed` is terminal. */
  public get state(): StreamState {
    return this.currentState;
  }

  public start(): void {
    if (this.isDestroyed) {
      throw new Error("Cannot start a destroyed stream");
    }

    if (this.currentState == StreamState.Failed) {
      throw new Error(
        "Cannot start a stream that used up its retries; build a new stream from the client",
      );
    }

    if (this.subscription) return;
    this.subscription = this.streamFactory();
    this.streamError = null;

    this.updateState(
      this.currentState == StreamState.Idle ||
        this.currentState == StreamState.Stopped
        ? StreamState.Connecting
        : StreamState.Reconnecting,
    );

    if (
      this.currentState == StreamState.Reconnecting ||
      this.currentState == StreamState.Connecting
    )
      this.scheduleConnectionStable();

    this.subscription.on("data", (data: StreamResponse) => {
      if (
        this.currentState == StreamState.Reconnecting ||
        this.currentState == StreamState.Connecting
      )
        this.markConnectionStable();
      this.emit("data", data);
    });
    this.subscription.on("error", (error) => {
      if (error.code == 1) return;
      this.streamError = error;
    });
    this.subscription.on("end", () => this.handleReconnection());
  }

  public stop(): void {
    // a failed stream is finished; stopping it would hand start() a way back in
    if (
      this.currentState == StreamState.Idle ||
      this.currentState == StreamState.Destroyed ||
      this.currentState == StreamState.Failed
    )
      return;
    this.clearStableConnectionTimeout();
    this.clearReconnectionTimeout();
    this.clearSubscription();
    this.updateState(StreamState.Stopped);
    this.emit("disconnect", {
      reason: StreamDisconnectReason.UserStopped,
      willRetry: false,
    });
  }

  public destroy(): void {
    if (this.isDestroyed) return;
    if (this.subscription) {
      this.subscription.destroy();
      this.subscription.removeAllListeners();
      this.clearSubscription();
    }
    this.clearStableConnectionTimeout();
    this.clearReconnectionTimeout();
    this.updateState(StreamState.Destroyed);
    this.emit("disconnect", {
      reason: StreamDisconnectReason.UserStopped,
      willRetry: false,
    });
  }

  private get isDestroyed(): boolean {
    return this.currentState == StreamState.Destroyed;
  }

  private updateState(newState: StreamState): void {
    if (this.currentState === newState) return;
    this.currentState = newState;
  }

  private handleReconnection(): void {
    if (
      this.currentState == StreamState.Stopped ||
      this.currentState == StreamState.Failed
    )
      return;

    this.clearStableConnectionTimeout();
    this.clearReconnectionTimeout();
    this.clearSubscription();

    const streamError = this.streamError;
    if (streamError) {
      const path = getServiceAndMethodFromPath(this.path);
      delete streamError.metadata;
      const emittedError: any = streamError;
      emittedError.serviceName = path.serviceName;
      emittedError.methodName = path.methodName;
      this.emit("error", emittedError);
    }
    const retryAttemptsRemaining: boolean =
      this.retryAttempts < this.retryConfig.maxAttempts;
    let willRetry: boolean = this.retryConfig.enabled && retryAttemptsRemaining;
    if (willRetry && streamError)
      willRetry = ifRetryableError(streamError.code);

    const reason: StreamDisconnectReason = !retryAttemptsRemaining
      ? StreamDisconnectReason.MaxRetries
      : streamError
        ? StreamDisconnectReason.StreamError
        : StreamDisconnectReason.StreamEnded;

    this.emit("disconnect", {
      reason,
      willRetry,
      attempt: willRetry ? this.retryAttempts + 1 : undefined,
    });

    if (!retryAttemptsRemaining) {
      const path = getServiceAndMethodFromPath(this.path);
      this.emit("error", {
        name: "MAX_RETRIES",
        message: `Max retries (${this.retryConfig.maxAttempts}) reached`,
        serviceName: path.serviceName,
        methodName: path.methodName,
      });
    }

    if (!willRetry) {
      // Out of retries means this stream is finished: start() refuses from here
      // and the caller builds a new stream instead of reviving a dead one.
      this.updateState(
        retryAttemptsRemaining ? StreamState.Stopped : StreamState.Failed,
      );
      return;
    }

    this.updateState(StreamState.Reconnecting);

    const currentBackoff = this.calculateBackoff(streamError);
    this.retryAttempts++;

    this.reconnectionTimeout = setTimeout(() => {
      this.emit("retry", {
        attempt: this.retryAttempts,
        delayMs: currentBackoff,
        nextBackoff: this.calculateBackoff(streamError),
      });
      this.start();
    }, currentBackoff);
  }

  private scheduleConnectionStable(): void {
    if (this.retryConfig.stableConnectionMs <= 0) return;
    this.clearStableConnectionTimeout();
    this.stableConnectionTimeout = setTimeout(
      () => this.markConnectionStable(),
      this.retryConfig.stableConnectionMs,
    );
  }

  private clearStableConnectionTimeout(): void {
    if (this.stableConnectionTimeout)
      clearTimeout(this.stableConnectionTimeout);
    this.stableConnectionTimeout = null;
  }

  private markConnectionStable(): void {
    if (
      this.currentState != StreamState.Connecting &&
      this.currentState != StreamState.Reconnecting
    )
      return;
    this.updateState(StreamState.Connected);
    this.emit("connect", {
      isReconnect: this.retryAttempts > 0,
      attempt: this.retryAttempts,
    });
    // one message proves the subscription works, so the budget starts over
    this.retryAttempts = 0;
    this.clearStableConnectionTimeout();
  }

  private clearReconnectionTimeout(): void {
    if (this.reconnectionTimeout) clearTimeout(this.reconnectionTimeout);
    this.reconnectionTimeout = null;
  }

  private clearSubscription(): void {
    if (!this.subscription) return;
    this.subscription.cancel();
    this.subscription.on("error", () => {});
    this.subscription = null;
  }

  private calculateBackoff(streamError: ServerErrorResponse | null): number {
    const baseDelay =
      streamError?.code == status.RESOURCE_EXHAUSTED
        ? Math.max(5000, this.retryConfig.initialDelayMs)
        : this.retryConfig.initialDelayMs;

    const finalDelay =
      baseDelay *
      Math.pow(this.retryConfig.backoffMultiplier, this.retryAttempts);

    return Math.min(finalDelay, this.retryConfig.maxDelayMs);
  }
}
