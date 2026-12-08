import type { ClientGateway } from './types';

const gateways = new Map<string, ClientGateway>();

/** Adds the browser side of a gateway, or replaces the one with the same type. */
export function registerClientGateway(gateway: ClientGateway) {
  gateways.set(gateway.type, gateway);
}

export function getClientGateway(type: string): ClientGateway | undefined {
  return gateways.get(type);
}

export function listClientGateways(): ClientGateway[] {
  return [...gateways.values()];
}
