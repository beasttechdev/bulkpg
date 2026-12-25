import { MockPaymentProviderAdapter } from './mock.adapter';
import type { ProviderCapabilities } from '@payorch/contracts';

/**
 * Second independent sandbox provider adapter registered in ProviderRegistry.
 * Proves extensible multi-provider routing and verification without touching the public PayIN API.
 */
export class SecondaryMockProviderAdapter extends MockPaymentProviderAdapter {
  override readonly code = 'mock_secondary';
  override readonly displayName = 'Secondary Sandbox Mock Provider';
  override readonly capabilities: ProviderCapabilities = {
    supportsCheckout: true,
    eligiblePaymentMethods: ['MOCK_UPI_ALT'],
    supportsStatusLookup: true,
    supportsWebhooks: true,
    supportsDynamicQr: false,
    supportsRefunds: false,
    supportsSettlements: false,
    supportsReporting: false,
    supportsAccountHealth: true,
    supportsSandbox: true,
    supportsLive: false,
  };
}
