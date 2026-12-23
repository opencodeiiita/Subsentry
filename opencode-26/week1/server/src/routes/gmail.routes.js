import { Router } from 'express';
import {
    initiateAuth,
    handleCallback,
    getStatus,
    disconnect,
    fetchEmails,
    parseEmailsEndpoint,
    saveSubscriptions,
    listCandidates,
    approveCandidateEndpoint,
    rejectCandidateEndpoint,
    batchApproveCandidatesEndpoint,
} from '../controllers/gmail.controller.js';

const router = Router();

/**
 * Gmail OAuth Routes
 * 
 * GET  /api/gmail/auth                       - Get OAuth URL to start connection
 * GET  /api/gmail/callback                   - Handle Google OAuth callback
 * GET  /api/gmail/status                     - Check connection status
 * POST /api/gmail/disconnect                 - Remove Gmail connection
 * GET  /api/gmail/emails                     - Fetch transactional emails
 * POST /api/gmail/parse                      - Parse emails for subscription data
 * POST /api/gmail/save                       - Save parsed emails as candidates
 * GET  /api/gmail/candidates                 - List parsed subscription candidates
 * POST /api/gmail/candidates/batch-approve   - Batch approve multiple candidates
 * POST /api/gmail/candidates/:id/approve     - Approve single candidate
 * POST /api/gmail/candidates/:id/reject      - Reject single candidate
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

// Parse emails for subscription data
router.post('/parse', parseEmailsEndpoint);

// Save parsed emails as subscription candidates
router.post('/save', saveSubscriptions);

// Candidate review & approval workflow
router.get('/candidates', listCandidates);
router.post('/candidates/batch-approve', batchApproveCandidatesEndpoint);
router.post('/candidates/:id/approve', approveCandidateEndpoint);
router.post('/candidates/:id/reject', rejectCandidateEndpoint);

export default router;



