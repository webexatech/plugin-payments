import type { GatewaySummary } from '../../common/constants';
import type { ServerGateway } from './types';

/** The gateways this server can take payments with. Other plugins register more. */
export class GatewayRegistry {
  private readonly gateways = new Map<string, ServerGateway>();

  /** Adds a gateway, or replaces the one with the same type. */
  register(gateway: ServerGateway) {
    this.gateways.set(gateway.type, gateway);
  }

  get(type: string): ServerGateway | undefined {
    return this.gateways.get(type);
  }

  list(): GatewaySummary[] {
    return [...this.gateways.values()].map(({ type, title }) => ({ type, title }));
  }
}
