export class DirectFailure extends Error {
  readonly reason: 'profile' | 'missing-key' | 'auth' | 'forbidden' | 'rate-limit' | 'provider-auth' | 'provider-forbidden' | 'provider-rate-limit' | 'provider-http' | 'redirect' | 'timeout' | 'network' | 'http' | 'schema' | 'size' | 'secret-protection';
  readonly status?: number;
  readonly retryAt?: number;
  constructor(reason: DirectFailure['reason'], status?: number, retryAt?: number) {
    super(reason);
    this.reason = reason;
    if (status !== undefined) this.status = status;
    if (retryAt !== undefined && Number.isFinite(retryAt)) this.retryAt = retryAt;
  }
}

export function directErrorMessage(failure: DirectFailure): string {
  switch (failure.reason) {
    case 'profile': return 'CPA address is invalid or unsafe. Use HTTPS, or HTTP on localhost/127.0.0.1/::1.';
    case 'missing-key': return 'Add the CPA Management API key for this connection.';
    case 'secret-protection': return 'Orca secure secret storage is unavailable; the management key was not saved.';
    case 'auth': return 'CPA rejected the Management API key (401). Check the key for this CPA address.';
    case 'forbidden': return 'CPA refused remote management access (403). Check its remote-management settings.';
    case 'rate-limit': return 'CPA rate-limited the request (429). Wait before retrying.';
    case 'provider-auth': return 'The provider rejected its quota request (401); the CPA Management API key is still valid.';
    case 'provider-forbidden': return 'The provider refused its quota request (403).';
    case 'provider-rate-limit': return 'The provider rate-limited its quota request (429). Retry later.';
    case 'provider-http': return `The provider quota request returned HTTP ${failure.status ?? 'error'}.`;
    case 'redirect': return 'CPA redirected the request; redirects are blocked to protect the management key.';
    case 'timeout': return 'CPA did not respond before the request timeout.';
    case 'network': return 'Could not connect to CPA. Check the address and network path.';
    case 'schema': return 'CPA returned an unsupported Management API response.';
    case 'size': return 'CPA response exceeded the 1 MiB safety limit.';
    case 'http': return `CPA returned HTTP ${failure.status ?? 'error'}.`;
  }
}
