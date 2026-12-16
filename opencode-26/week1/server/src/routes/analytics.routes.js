import { Router } from 'express';
import { asyncHandler } from '../middleware/errorHandler.js';
import { getOverview } from '../controllers/analytics.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

// All analytics routes require authentication
router.use(requireAuth);

router.get('/overview', asyncHandler(getOverview));

export default router;
