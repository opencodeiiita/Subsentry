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
 * Gmail OAuth & Candidate Review Routes
 *
 * GET  /api/gmail/auth                        - Get OAuth URL to start connection
 * GET  /api/gmail/callback                    - Handle Google OAuth callback
 * GET  /api/gmail/status                      - Check connection status
 * POST /api/gmail/disconnect                  - Remove Gmail connection
 * GET  /api/gmail/emails                      - Fetch transactional emails
 * POST /api/gmail/parse                       - Parse emails for subscription data
 * POST /api/gmail/save                        - Save parsed emails as review candidates
 * GET  /api/gmail/candidates                  - List candidates by review status
 * POST /api/gmail/candidates/batch-approve    - Batch approve selected candidates
 * POST /api/gmail/candidates/:id/approve      - Approve candidate with optional overrides
 * POST /api/gmail/candidates/:id/reject       - Reject candidate
 */

router.get('/auth', initiateAuth);
router.get('/callback', handleCallback);
router.get('/status', getStatus);
router.post('/disconnect', disconnect);
router.get('/emails', fetchEmails);
router.post('/parse', parseEmailsEndpoint);
router.post('/save', saveSubscriptions);

router.get('/candidates', listCandidates);
router.post('/candidates/batch-approve', batchApproveCandidatesEndpoint);
router.post('/candidates/:id/approve', approveCandidateEndpoint);
router.post('/candidates/:id/reject', rejectCandidateEndpoint);

export default router;
