import { SSRFGuard } from '../SSRFGuard.js';
import { ExpressAnalyzer } from '../../analyzers/express/ExpressAnalyzer.js';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function runTests() {
  console.log('--- TEST SUITE: MOUNT RESOLVER, UNRESOLVED ROUTES & SSRF GUARD ---\n');

  // ==========================================
  // PART 1: TEST SSRF GUARD
  // ==========================================
  console.log('1. Testing SSRFGuard Hardening:');

  const attackVectors = [
    { url: 'http://169.254.169.254/latest/meta-data/', expectedSafe: false, name: 'AWS/GCP/Azure IMDS IPv4' },
    { url: 'http://169.254.169.253/', expectedSafe: false, name: 'Link-Local AWS DNS' },
    { url: 'http://100.100.100.200/latest/meta-data/', expectedSafe: false, name: 'Alibaba Cloud IMDS' },
    { url: 'http://metadata.google.internal/computeMetadata/v1/', expectedSafe: false, name: 'Google Metadata Host' },
    { url: 'http://instance-data/latest/meta-data/', expectedSafe: false, name: 'Instance Data Host' },
    { url: 'http://169.254.169.254.nip.io/', expectedSafe: false, name: 'Wildcard DNS pointing to IMDS' },
    { url: 'http://2852039166/', expectedSafe: false, name: 'Dword Decimal IP encoding of 169.254.169.254' },
    { url: 'http://0xa9fea9fe/', expectedSafe: false, name: 'Hexadecimal IP encoding of 169.254.169.254' },
    { url: 'http://0251.0376.0251.0376/', expectedSafe: false, name: 'Octal IP encoding of 169.254.169.254' },
    { url: 'http://[::ffff:169.254.169.254]/', expectedSafe: false, name: 'IPv4-mapped IPv6 IMDS' },
    { url: 'file:///etc/passwd', expectedSafe: false, name: 'Local File Scheme Protocol' },
    { url: 'gopher://127.0.0.1:6379/_flushall', expectedSafe: false, name: 'Gopher Protocol' },
    { url: 'ftp://ftp.example.com/', expectedSafe: false, name: 'FTP Protocol' },
    { url: 'http://localhost:22/', expectedSafe: false, name: 'Restricted Port: SSH (22)' },
    { url: 'http://localhost:2375/version', expectedSafe: false, name: 'Restricted Port: Docker (2375)' },
    { url: 'http://localhost:6379/', expectedSafe: false, name: 'Restricted Port: Redis (6379)' },
    { url: 'http://localhost:3000/api/users', expectedSafe: true, name: 'Safe Local API Port (3000)' },
    { url: 'https://api.github.com/repos', expectedSafe: true, name: 'Safe External Public HTTPS API' },
  ];

  let ssrfPassCount = 0;
  for (const v of attackVectors) {
    const res = await SSRFGuard.validateUrl(v.url, { allowLocalhost: true });
    if (res.isSafe === v.expectedSafe) {
      console.log(`  ✓ [PASS] ${v.name}: isSafe=${res.isSafe} ${!res.isSafe ? `(Blocked: ${res.reason})` : ''}`);
      ssrfPassCount++;
    } else {
      console.error(`  ✗ [FAIL] ${v.name}: expected safe=${v.expectedSafe}, got=${res.isSafe}. Reason: ${res.reason}`);
    }
  }

  console.log(`\nSSRF Results: ${ssrfPassCount}/${attackVectors.length} Passed.\n`);
  if (ssrfPassCount !== attackVectors.length) {
    throw new Error('SSRF test suite had failures!');
  }

  // ==========================================
  // PART 2: TEST MOUNT RESOLVER & UNRESOLVED ROUTES
  // ==========================================
  console.log('2. Testing Mount Resolver & Route Flagging on Demo API:');
  const demoApiDir = path.resolve(__dirname, '..', '..', '..', '..', 'examples', 'demo-api');
  const analyzer = new ExpressAnalyzer();
  const result = await analyzer.analyze(demoApiDir, 'test-project');

  console.log(`  Discovered ${result.endpoints.length} endpoints in demo-api`);
  const resolvedEndpoints = result.endpoints.filter((e) => !e.isUnresolved);
  const unresolvedEndpoints = result.endpoints.filter((e) => e.isUnresolved);

  console.log(`  Resolved Endpoints (${resolvedEndpoints.length}):`);
  resolvedEndpoints.forEach((e) => {
    console.log(`    - ${e.method} ${e.path} (confidence: ${e.confidenceScore}, detection: ${e.detectionType})`);
  });

  console.log(`  Unresolved Endpoints (${unresolvedEndpoints.length}):`);
  unresolvedEndpoints.forEach((e) => {
    console.log(`    - [UNRESOLVED] ${e.method} ${e.path} -> Reason: ${e.unresolvedReason}`);
  });

  // Verify mount prefixes are combined properly (/api/v1/...)
  const authEndpoints = result.endpoints.filter((e) => e.path.startsWith('/api/v1/auth'));
  const userEndpoints = result.endpoints.filter((e) => e.path.startsWith('/api/v1/users'));
  const productEndpoints = result.endpoints.filter((e) => e.path.startsWith('/api/v1/products'));

  console.log(`\n  Mount Prefix Integrity Checks:`);
  console.log(`    /api/v1/auth endpoints: ${authEndpoints.length} (Expected > 0)`);
  console.log(`    /api/v1/users endpoints: ${userEndpoints.length} (Expected > 0)`);
  console.log(`    /api/v1/products endpoints: ${productEndpoints.length} (Expected > 0)`);

  if (authEndpoints.length === 0 || userEndpoints.length === 0 || productEndpoints.length === 0) {
    throw new Error('Mount resolver failed to bind /api/v1 prefix to sub-routes!');
  }

  // 3. Verify no fabricated results exist
  const fakeHealth = result.endpoints.filter((e) => e.sourceFile === 'system');
  if (fakeHealth.length > 0) {
    throw new Error('Found fabricated health endpoint with sourceFile=system!');
  }

  const fakeSecurity = result.securityFindings.filter((s) => s.sourceFile === 'server/app');
  if (fakeSecurity.length > 0) {
    throw new Error('Found fabricated security finding with sourceFile=server/app!');
  }

  console.log(`\n  Fabrication Checks:`);
  console.log(`    Invented health endpoints: 0 (PASSED)`);
  console.log(`    Fake security warnings (server/app): 0 (PASSED)`);
  console.log(`    Real security findings: ${result.securityFindings.length}`);
  result.securityFindings.forEach((s) => {
    console.log(`      - ${s.title} at ${s.sourceFile}:${s.lineNumber}`);
  });

  console.log('\n  ✓ All Mount Resolver & Anti-Fabrication integrity checks passed!');
  console.log('\nALL FIXES VERIFIED SUCCESSFULLY!\n');
}

runTests().catch((err) => {
  console.error('Test suite failed:', err);
  process.exit(1);
});
