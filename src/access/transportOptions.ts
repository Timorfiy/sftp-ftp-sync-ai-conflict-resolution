import { isIP } from 'net';
import type { ConnectionOptions } from 'tls';
import { TypedFailure } from '../errors/actionable';

// A TLS options object can override the address, socket and verifier. Never
// pass one from a workspace through to basic-ftp, even on a reused connection.
export function ftpsOptions(host: string, raw?: object | null): ConnectionOptions {
  const fail = () => {
    throw new TypedFailure('configuration.invalid',
      'secureOptions: Use a trusted CA and TLS 1.2 or 1.3. Certificate checks must remain enabled for this host.',
      { openConfig: true });
  };
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) fail();
  const options = (raw ?? {}) as ConnectionOptions;
  const allowed = ['ca', 'minVersion', 'maxVersion', 'rejectUnauthorized', 'servername'];
  if (Object.keys(options).some(key => !allowed.includes(key)) ||
      (options.rejectUnauthorized !== undefined && options.rejectUnauthorized !== true) ||
      (options.servername !== undefined && options.servername !== host)) fail();

  const { ca, minVersion, maxVersion } = options;
  for (const version of [minVersion, maxVersion]) {
    if (version !== undefined && version !== 'TLSv1.2' && version !== 'TLSv1.3') fail();
  }
  if (minVersion && maxVersion && minVersion > maxVersion) fail();
  if (ca !== undefined) {
    const certificates = Array.isArray(ca) ? ca : [ca];
    if (!certificates.length || certificates.some(cert =>
      !(typeof cert === 'string' || Buffer.isBuffer(cert)) || !cert.length)) fail();
  }
  return {
    rejectUnauthorized: true,
    ...(isIP(host) ? {} : { servername: host }),
    ...(ca !== undefined ? { ca } : {}),
    ...(minVersion ? { minVersion } : {}),
    ...(maxVersion ? { maxVersion } : {}),
  };
}
