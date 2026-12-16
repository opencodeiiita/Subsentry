import { Router } from 'express';
import { asyncHandler } from '../middleware/errorHandler.js';
import requireAuth from '../middleware/requireAuth.js';
import {
  createSubscription,
  getUserSubscriptions,
  updateSubscription,
  deleteSubscription,
} from '../controllers/subscription.controller.js';

const router = Router();

router.post('/', requireAuth, asyncHandler(createSubscription));
router.get('/', requireAuth, asyncHandler(getUserSubscriptions));
router.put('/:id', requireAuth, asyncHandler(updateSubscription));
router.delete('/:id', requireAuth, asyncHandler(deleteSubscription));

export default router;
