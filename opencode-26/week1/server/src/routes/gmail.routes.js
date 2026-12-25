import { Router } from 'express';
import requireAuth from '../middleware/requireAuth.js';
import {
    initiateAuth,
    handleCallback,
    getStatus,
    disconnect,
    fetchEmails,
    syncEmails,
    parseEmailsEndpoint,
    saveSubscriptions,
    syncEmails,
    getCandidates,
    approve,
    reject,
    batchApprove,
} from '../controllers/gmail.controller.js';

const router = Router();

/**
 * Gmail OAuth Routes
 * 
 * GET  /api/gmail/auth       - Get OAuth URL to start connection
 * GET  /api/gmail/callback   - Handle Google OAuth callback
 * GET  /api/gmail/status     - Check connection status
 * POST /api/gmail/disconnect - Remove Gmail connection
 * GET  /api/gmail/emails     - Fetch transactional emails
 * GET|POST /api/gmail/sync  - Scan one page of a date range and stage new candidates
 * POST /api/gmail/parse      - Parse emails for subscription data
 * POST /api/gmail/save       - Stage parsed emails for review
 * GET|POST /api/gmail/sync   - Scan one page of a date range and stage new emails
 */

// Start OAuth flow - returns auth URL
router.get('/auth', initiateAuth);

// OAuth callback from Google (no auth middleware - state validates user)
router.get('/callback', handleCallback);

// Check connection status
router.get('/status', getStatus);

// Disconnect Gmail
router.post('/disconnect', disconnect);

// Fetch transactional emails
router.get('/emails', fetchEmails);

// Scan one page of a date range and stage new candidates
router.route('/sync').get(syncEmails).post(syncEmails);

// Parse emails for subscription data
router.post('/parse', parseEmailsEndpoint);

// Stage parsed emails for review
router.post('/save', saveSubscriptions);

// Scan the mailbox page by page
router.route('/sync').get(syncEmails).post(syncEmails);

router.get('/candidates', getCandidates);
router.post('/candidates/batch-approve', batchApprove);
router.post('/candidates/:id/approve', approve);
router.post('/candidates/:id/reject', reject);

export default router;
