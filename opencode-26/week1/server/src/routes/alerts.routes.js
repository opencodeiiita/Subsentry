import { Router } from 'express';
import { asyncHandler } from '../middleware/errorHandler.js';
import { getRules, updateRules, getUpcoming } from '../controllers/alerts.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

// Protect all routes
router.use(requireAuth);

router.get('/rules', asyncHandler(getRules));
router.post('/rules', asyncHandler(updateRules));
router.get('/upcoming', asyncHandler(getUpcoming));

export default router;
