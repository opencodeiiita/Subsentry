
import { Router } from 'express';
import {
    initiateAuth,
    handleCallback,
    getStatus,
    disconnect,
    fetchEmails,
    parseEmailsEndpoint,
    saveSubscriptions,
} from '../controllers/gmail.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

/**
 * Gmail OAuth Routes
 */

// Start OAuth flow
router.get('/auth', requireAuth, initiateAuth);

// Google OAuth callback remains public.
// OAuth state must validate and identify the user.
router.get('/callback', handleCallback);

// Protected Gmail routes
router.get('/status', requireAuth, getStatus);
router.post('/disconnect', requireAuth, disconnect);
router.get('/emails', requireAuth, fetchEmails);
router.post('/parse', requireAuth, parseEmailsEndpoint);
router.post('/save', requireAuth, saveSubscriptions);

export default router;
