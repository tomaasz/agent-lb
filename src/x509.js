// Minimal pure-JS X.509 certificate generation (no external deps).
//
// node:crypto can create keypairs and sign, but cannot issue certificates, so
// we hand-encode the (small) ASN.1 DER cert envelope and sign the TBS with the
// issuer key. Used only to mint a local CA + a leaf for the MITM proxy, which
// the launched claude process trusts via NODE_EXTRA_CA_CERTS. Nothing here is a
// general-purpose ASN.1 library — just what these two certs need.

import { generateKeyPair, generateKeyPairSync, sign as cryptoSign, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const generateKeyPairAsync = promisify(generateKeyPair);

// ── ASN.1 DER primitives ──────────────────────────────────────

function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  let x = n;
  while (x > 0) { bytes.unshift(x & 0xff); x = Math.floor(x / 256); }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

const seq = (items) => tlv(0x30, Buffer.concat(items));
const set = (items) => tlv(0x31, Buffer.concat(items));
const NULL = Buffer.from([0x05, 0x00]);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const octet = (buf) => tlv(0x04, buf);
const bitString = (buf) => tlv(0x03, Buffer.concat([Buffer.from([0]), buf])); // 0 unused bits
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const explicit = (n, content) => tlv(0xa0 | n, content);   // [n] constructed
const ctxPrim = (n, content) => tlv(0x80 | n, content);    // [n] primitive

function integer(buf) {
  let b = Buffer.isBuffer(buf) ? Buffer.from(buf) : Buffer.from([buf]);
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++; // strip leading zeros
  b = b.subarray(i);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); // keep positive
  return tlv(0x02, b);
}

function oid(dotted) {
  const parts = dotted.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    const group = [v & 0x7f];
    v = Math.floor(v / 128);
    while (v > 0) { group.unshift((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
    out.push(...group);
  }
  return tlv(0x06, Buffer.from(out));
}

/**
 * Encode a certificate validity timestamp per RFC 5280 §4.1.2.5:
 * - dates before 2050-01-01T00:00:00Z -> ASN.1 UTCTime (tag 0x17, YYMMDDHHMMSSZ)
 * - dates >= 2050-01-01T00:00:00Z     -> ASN.1 GeneralizedTime (tag 0x18, YYYYMMDDHHMMSSZ)
 */
export function encodeCertTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  const z = (n) => String(n).padStart(2, '0');
  const year = d.getUTCFullYear();
  const body =
    `${z(d.getUTCMonth() + 1)}${z(d.getUTCDate())}` +
    `${z(d.getUTCHours())}${z(d.getUTCMinutes())}${z(d.getUTCSeconds())}Z`;
  if (year >= 2050 || year < 1950) {
    return tlv(0x18, Buffer.from(`${String(year).padStart(4, '0')}${body}`, 'ascii'));
  }
  return tlv(0x17, Buffer.from(`${z(year % 100)}${body}`, 'ascii'));
}

function pem(der, label) {
  const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

// ── cert pieces ───────────────────────────────────────────────

const SIG_ALG = seq([oid('1.2.840.113549.1.1.11'), NULL]); // sha256WithRSAEncryption

function nameCN(cn) {
  return seq([set([seq([oid('2.5.4.3'), utf8(cn)])])]); // RDNSequence with one CN
}

function ext(extOid, critical, valueDer) {
  const items = [oid(extOid)];
  if (critical) items.push(bool(true));
  items.push(octet(valueDer));
  return seq(items);
}

// keyUsage BIT STRING from named bit positions (bit 0 = MSB of first byte).
function keyUsage(bits) {
  const max = Math.max(...bits);
  const nbytes = Math.floor(max / 8) + 1;
  const bytes = Buffer.alloc(nbytes);
  for (const b of bits) bytes[Math.floor(b / 8)] |= 0x80 >> (b % 8);
  const unused = nbytes * 8 - (max + 1);
  return tlv(0x03, Buffer.concat([Buffer.from([unused]), bytes]));
}

function buildCert({ subjectCN, issuerCN, spkiDer, signKey, isCA, altDnsNames = [], days, now = new Date() }) {
  const base = now instanceof Date ? now : new Date(now);
  const notBefore = new Date(base.getTime() - 60 * 60 * 1000);          // 1h back for clock skew
  const notAfter = new Date(base.getTime() + days * 24 * 60 * 60 * 1000);

  const extList = [];
  extList.push(ext('2.5.29.19', true, isCA ? seq([bool(true)]) : seq([]))); // basicConstraints
  extList.push(ext('2.5.29.15', true, isCA
    ? keyUsage([0, 5, 6])   // digitalSignature, keyCertSign, cRLSign
    : keyUsage([0, 2])));   // digitalSignature, keyEncipherment
  if (!isCA) {
    extList.push(ext('2.5.29.37', false, seq([oid('1.3.6.1.5.5.7.3.1')]))); // extKeyUsage serverAuth
    if (altDnsNames.length) {
      extList.push(ext('2.5.29.17', false, seq(altDnsNames.map((d) => ctxPrim(2, Buffer.from(d)))))); // SAN dNSName
    }
  }

  const tbs = seq([
    explicit(0, integer(Buffer.from([2]))),  // version v3
    integer(randomBytes(16)),                // serial
    SIG_ALG,
    nameCN(issuerCN),
    seq([encodeCertTime(notBefore), encodeCertTime(notAfter)]),
    nameCN(subjectCN),
    spkiDer,                                  // SubjectPublicKeyInfo (already DER)
    explicit(3, seq(extList)),
  ]);

  const signature = cryptoSign('sha256', tbs, signKey); // RSASSA-PKCS1-v1_5
  return pem(seq([tbs, SIG_ALG, bitString(signature)]), 'CERTIFICATE');
}

// ── public API ────────────────────────────────────────────────

function formatRsaKey({ publicKey, privateKey }) {
  return {
    privateKey,
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    spkiDer: publicKey.export({ type: 'spki', format: 'der' }),
  };
}

function newRsaKey() {
  return formatRsaKey(generateKeyPairSync('rsa', { modulusLength: 2048 }));
}

async function newRsaKeyAsync() {
  return formatRsaKey(await generateKeyPairAsync('rsa', { modulusLength: 2048 }));
}

// Default lifetimes. Callers (tests) may shorten them to exercise renewal.
export const CA_DAYS = 3650;
export const LEAF_DAYS = 825;

export function createCA(cn = 'AgentLB Local CA', { days = CA_DAYS, now } = {}) {
  const key = newRsaKey();
  const certPem = buildCert({
    subjectCN: cn, issuerCN: cn, spkiDer: key.spkiDer, signKey: key.privateKey,
    isCA: true, days, now,
  });
  return { cn, certPem, keyPem: key.keyPem, privateKey: key.privateKey };
}

export function createLeaf(hosts, ca, { days = LEAF_DAYS, now } = {}) {
  const list = Array.isArray(hosts) ? hosts : [hosts];
  const key = newRsaKey();
  const certPem = buildCert({
    subjectCN: list[0], issuerCN: ca.cn, spkiDer: key.spkiDer, signKey: ca.privateKey,
    isCA: false, altDnsNames: list, days, now,
  });
  return { certPem, keyPem: key.keyPem };
}

/**
 * Generate a fresh CA + a leaf covering `hosts` (string or array). Returns PEM
 * strings. `caDays` / `leafDays` override the default lifetimes (tests).
 */
export function generateCertChain(hosts, { caDays = CA_DAYS, leafDays = LEAF_DAYS, now } = {}) {
  const ca = createCA(undefined, { days: caDays, now });
  const leaf = createLeaf(hosts, ca, { days: leafDays, now });
  return {
    caCertPem: ca.certPem,
    caKeyPem: ca.keyPem,
    leafCertPem: leaf.certPem,
    leafKeyPem: leaf.keyPem,
  };
}

export async function createCAAsync(cn = 'AgentLB Local CA', { days = CA_DAYS, now } = {}) {
  const key = await newRsaKeyAsync();
  const certPem = buildCert({
    subjectCN: cn, issuerCN: cn, spkiDer: key.spkiDer, signKey: key.privateKey,
    isCA: true, days, now,
  });
  return { cn, certPem, keyPem: key.keyPem, privateKey: key.privateKey };
}

export async function createLeafAsync(hosts, ca, { days = LEAF_DAYS, now } = {}) {
  const list = Array.isArray(hosts) ? hosts : [hosts];
  const key = await newRsaKeyAsync();
  const certPem = buildCert({
    subjectCN: list[0], issuerCN: ca.cn, spkiDer: key.spkiDer, signKey: ca.privateKey,
    isCA: false, altDnsNames: list, days, now,
  });
  return { certPem, keyPem: key.keyPem };
}

/**
 * Off-thread equivalent of generateCertChain(): generates both RSA-2048 keypairs
 * concurrently on the libuv threadpool so certificate minting/renewal never
 * blocks the proxy event loop.
 */
export async function generateCertChainAsync(hosts, { caDays = CA_DAYS, leafDays = LEAF_DAYS, now } = {}) {
  const list = Array.isArray(hosts) ? hosts : [hosts];
  const cn = 'AgentLB Local CA';
  const [caKey, leafKey] = await Promise.all([newRsaKeyAsync(), newRsaKeyAsync()]);
  const caCertPem = buildCert({
    subjectCN: cn, issuerCN: cn, spkiDer: caKey.spkiDer, signKey: caKey.privateKey,
    isCA: true, days: caDays, now,
  });
  const leafCertPem = buildCert({
    subjectCN: list[0], issuerCN: cn, spkiDer: leafKey.spkiDer, signKey: caKey.privateKey,
    isCA: false, altDnsNames: list, days: leafDays, now,
  });
  return {
    caCertPem,
    caKeyPem: caKey.keyPem,
    leafCertPem,
    leafKeyPem: leafKey.keyPem,
  };
}
