import { ChannelCredentials, credentials, ChannelOptions } from "@grpc/grpc-js";

import { StreamManager } from "../../../managers/StreamManager";
import type { StreamManagerRetryConfig } from "../../../types/stream";
import {
  InjectiveOracleRPCClient,
  StreamPricesByMarketsRequest,
  StreamPricesByMarketsResponse,
  InjectiveOracleRPCService,
} from "../../../gen/exchange/injective_oracle_rpc";

export class IndexerOracleStreamClient {
  private retryConfig?: Partial<StreamManagerRetryConfig>;
  private client: InjectiveOracleRPCClient;

  constructor(
    address: string,
    serverCredentials?: ChannelCredentials,
    options?: ChannelOptions,
    retryConfig?: Partial<StreamManagerRetryConfig>,
  ) {
    this.retryConfig = retryConfig;
    if (!serverCredentials) serverCredentials = credentials.createSsl();
    this.client = new InjectiveOracleRPCClient(
      address,
      serverCredentials,
      options,
    );
  }

  public streamPricesByMarkets(
    params?: Partial<StreamPricesByMarketsRequest>,
  ): StreamManager<StreamPricesByMarketsResponse> {
    const streamFactory = () =>
      this.client.streamPricesByMarkets(
        StreamPricesByMarketsRequest.create(params),
      );
    return new StreamManager(
      streamFactory,
      InjectiveOracleRPCService.streamPricesByMarkets.path,
      this.retryConfig,
    );
  }
}
