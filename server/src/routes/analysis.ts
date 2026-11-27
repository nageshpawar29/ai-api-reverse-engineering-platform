import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import axios from 'axios';
import { IngestionService } from '../services/IngestionService.js';
import { db } from '../db/index.js';
import { AppError } from '../middleware/errorHandler.js';
import { SSRFGuard } from '../security/SSRFGuard.js';

export const analysisRouter = Router();

// Multer storage for ZIP uploads
const uploadsDir = path.resolve(process.cwd(), 'storage', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const upload = multer({
  dest: uploadsDir,
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB max
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/zip' || file.originalname.endsWith('.zip')) {
      cb(null, true);
    } else {
      cb(new Error('Only .zip files are allowed'));
    }
  },
});

// POST /api/analysis/upload-zip
analysisRouter.post(
  '/upload-zip',
  upload.single('archive'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.file) {
        throw new AppError('No ZIP archive uploaded', 400);
      }
      const projectName = req.body.name || req.file.originalname.replace(/\.zip$/i, '');
      const project = await IngestionService.ingestZipArchive(req.file.path, projectName);

      res.status(202).json({
        message: 'ZIP archive uploaded and analysis queued',
        projectId: project.id,
        status: project.status,
      });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/analysis/clone-git
analysisRouter.post('/clone-git', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { repositoryUrl, branch, name } = req.body;
    if (!repositoryUrl) {
      throw new AppError('Repository URL is required', 400);
    }

    const project = await IngestionService.ingestGitRepository(
      repositoryUrl,
      branch || 'main',
      name
    );

    res.status(202).json({
      message: 'Git repository ingestion queued',
      projectId: project.id,
      status: project.status,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/analysis/load-demo
analysisRouter.post('/load-demo', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const project = await IngestionService.ingestDemoBackend(req.body.name);

    res.status(202).json({
      message: 'Demo backend loaded and analysis queued',
      projectId: project.id,
      status: project.status,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/analysis/:id/reanalyze
analysisRouter.post('/:id/reanalyze', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const projectId = req.params.id as string;
    const project = await db.getProject(projectId);
    if (!project) throw new AppError('Project not found', 404);

    setImmediate(() => {
      IngestionService.runAnalysisPipeline(project.id, project.storagePath).catch(console.error);
    });

    res.json({ message: 'Re-analysis queued successfully' });
  } catch (err) {
    next(err);
  }
});

// POST /api/analysis/proxy-test (Interactive API Playground Proxy with Hardened SSRF Defense)
analysisRouter.post('/proxy-test', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { method, url, headers, body } = req.body;
    if (!url) throw new AppError('Target URL is required', 400);

    // Hardened SSRF Guard: Protocol validation, link-local, cloud metadata, port restriction, and DNS resolution
    const validation = await SSRFGuard.validateUrl(url, {
      allowLocalhost: true, // Allow developers to live-test local microservice backends in Playground
      maxTimeoutMs: 8000,
    });

    if (!validation.isSafe) {
      throw new AppError(`SSRF Security Guard Blocked Request: ${validation.reason}`, 403);
    }

    const targetUrl = validation.normalizedUrl || url;
    const sanitizedHeaders = SSRFGuard.sanitizeProxyHeaders(headers);

    const targetResponse = await axios({
      method: method || 'GET',
      url: targetUrl,
      headers: sanitizedHeaders,
      data: body,
      timeout: 8000,
      maxContentLength: 5 * 1024 * 1024, // 5MB maximum response size to prevent DoS
      maxBodyLength: 5 * 1024 * 1024,
      maxRedirects: 5,
      beforeRedirect: (options: any) => {
        // Intercept and validate redirect locations against SSRF Guard
        const redirectHost = (options.hostname || '').toLowerCase();
        const redirectCanonical = SSRFGuard.parseCanonicalIp(redirectHost) || redirectHost;
        const check = SSRFGuard.isBlockedIp(redirectCanonical, true);
        if (check.blocked) {
          throw new AppError(`SSRF Blocked Redirect Target: ${check.reason}`, 403);
        }
      },
      validateStatus: () => true, // Forward all status codes (2xx, 4xx, 5xx) to playground
    });

    res.status(targetResponse.status).json({
      status: targetResponse.status,
      headers: targetResponse.headers,
      data: targetResponse.data,
      securityCheck: {
        passed: true,
        resolvedIps: validation.resolvedIps || [],
        defense: 'SSRFGuard v2.0 (Strict Protocol, Link-Local & Cloud Metadata Isolation)',
      },
    });
  } catch (err: any) {
    const statusCode = err.statusCode || (err.message?.includes('SSRF') ? 403 : 502);
    res.status(statusCode).json({
      status: statusCode,
      error: `Proxy request rejected: ${err.message}`,
    });
  }
});
