import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { ApiEndpoint, SecurityFinding } from '../../types/index.js';

export class SecurityAnalyzer {
  public static async analyze(
    projectDir: string,
    projectId: string,
    endpoints: ApiEndpoint[],
    allFiles: string[] = []
  ): Promise<SecurityFinding[]> {
    const findings: SecurityFinding[] = [];

    // 1. Missing Authentication on State-Modifying or Sensitive Routes
    const sensitivePathPatterns = [
      /users?(\/|$)/i,
      /admin(\/|$)/i,
      /orders?(\/|$)/i,
      /payments?(\/|$)/i,
      /accounts?(\/|$)/i,
      /settings?(\/|$)/i,
      /profile(\/|$)/i,
      /dashboard(\/|$)/i,
    ];

    for (const ep of endpoints) {
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(ep.method)) {
        const isPublicAuthAction =
          ep.path.endsWith('/login') ||
          ep.path.endsWith('/register') ||
          ep.path.endsWith('/signup') ||
          ep.path.endsWith('/health');

        if (!isPublicAuthAction && !ep.authRequired) {
          findings.push({
            id: `sec-${uuidv4().substring(0, 8)}`,
            projectId,
            endpointId: ep.id,
            severity: 'high',
            category: 'Broken Authentication',
            title: `State-Modifying Operation Lacks Authentication: ${ep.method} ${ep.path}`,
            description: `The endpoint ${ep.method} ${ep.path} modifies application data without enforcing an authentication guard (JWT/Bearer/Session) in its route middleware chain.`,
            sourceFile: ep.sourceFile,
            lineNumber: ep.lineStart || 1,
            recommendation:
              'Apply authentication middleware (e.g. requireAuth, verifyToken, or JWT guard) before executing the route handler.',
            detectionType: 'DETECTED',
            createdAt: new Date().toISOString(),
          });
        }
      }
    }

    // 2. Code Pattern Scans: Hardcoded Secrets, Dangerous APIs, SQL Injection, SSRF
    for (const filePath of allFiles) {
      try {
        const code = fs.readFileSync(filePath, 'utf-8');
        const relPath = path.relative(projectDir, filePath);
        const lines = code.split('\n');

        lines.forEach((line, idx) => {
          const lineNum = idx + 1;

          // Hard-coded secrets pattern
          if (
            /(jwt_secret|api_key|secret_key|private_key|database_password|db_password)\s*[:=]\s*["'][a-zA-Z0-9_\-!@#$%^&*]{8,}["']/i.test(
              line
            ) &&
            !line.includes('process.env')
          ) {
            findings.push({
              id: `sec-${uuidv4().substring(0, 8)}`,
              projectId,
              severity: 'critical',
              category: 'Hardcoded Secrets',
              title: `Potential Hardcoded Credential in ${path.basename(filePath)}`,
              description: `Detected literal secret token assignment on line ${lineNum}. Committing secrets to source control leads to credential leakage.`,
              sourceFile: relPath,
              lineNumber: lineNum,
              recommendation:
                'Move credentials and secret keys to environment variables and load them via process.env.',
              detectionType: 'DETECTED',
              createdAt: new Date().toISOString(),
            });
          }

          // Dangerous eval or child_process pattern
          if (/\beval\s*\(/.test(line) || /child_process\.(exec|execSync)\s*\(/.test(line)) {
            findings.push({
              id: `sec-${uuidv4().substring(0, 8)}`,
              projectId,
              severity: 'high',
              category: 'Arbitrary Code Execution',
              title: `Dangerous Dynamic Execution in ${path.basename(filePath)}`,
              description: `Usage of eval() or child_process.exec() detected on line ${lineNum}. Passing untrusted input to dynamic execution can result in remote code execution (RCE).`,
              sourceFile: relPath,
              lineNumber: lineNum,
              recommendation:
                'Avoid dynamic code evaluation. Use structured parsers or parameterized child_process.execFile() with sanitized argument lists.',
              detectionType: 'DETECTED',
              createdAt: new Date().toISOString(),
            });
          }

          // SQL String Concatenation injection risk
          if (
            /(query|execute)\s*\(\s*["'`]SELECT.+FROM.+\+\s*[a-zA-Z0-9_]/i.test(line) ||
            /(query|execute)\s*\(\s*`SELECT.+FROM.+\$\{[^}]+\}/i.test(line)
          ) {
            findings.push({
              id: `sec-${uuidv4().substring(0, 8)}`,
              projectId,
              severity: 'high',
              category: 'SQL Injection',
              title: `Raw SQL Concatenation Detected in ${path.basename(filePath)}`,
              description: `SQL query constructed using string concatenation or unescaped template literals on line ${lineNum}.`,
              sourceFile: relPath,
              lineNumber: lineNum,
              recommendation:
                'Use parameterized queries (e.g. query("SELECT * FROM users WHERE id = $1", [id])) or an ORM.',
              detectionType: 'DETECTED',
              createdAt: new Date().toISOString(),
            });
          }

          // Server-Side Request Forgery (SSRF) risk pattern
          if (
            /(?:axios|fetch|http\.get|https\.get|needle|got|superagent|urllib)\s*\(\s*(?:req\.(?:query|body|params)|url|targetUrl|webhookUrl|redirectUrl)/i.test(
              line
            ) &&
            !line.includes('SSRFGuard') &&
            !line.includes('isSafe') &&
            !line.includes('whitelist')
          ) {
            findings.push({
              id: `sec-ssrf-${uuidv4().substring(0, 8)}`,
              projectId,
              severity: 'high',
              category: 'Server-Side Request Forgery (SSRF)',
              title: `Unvalidated Outgoing Request (Potential SSRF) in ${path.basename(filePath)}`,
              description: `Detected HTTP client dispatching requests to dynamic or user-supplied URLs on line ${lineNum} without strict SSRF validation. Attackers may exploit this to probe internal cloud metadata (169.254.169.254) or intranet resources.`,
              sourceFile: relPath,
              lineNumber: lineNum,
              recommendation:
                'Validate user-supplied URLs against an allowlist of trusted domains, block private/link-local/metadata IP ranges, and disable automatic redirect following.',
              detectionType: 'DETECTED',
              createdAt: new Date().toISOString(),
            });
          }
        });
      } catch (err) {}
    }

    return findings;
  }
}
