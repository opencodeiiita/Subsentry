import { Router } from 'express';
import requireAuth from '../middleware/requireAuth.js';
import {
  createSubscription,
  getUserSubscriptions,
  exportSubscriptions,
  updateSubscription,
  deleteSubscription,
} from '../controllers/subscription.controller.js';

const router = Router();

router.post('/', requireAuth, createSubscription);
router.get('/', requireAuth, getUserSubscriptions);
router.get('/export', requireAuth, exportSubscriptions);
router.put('/:id', requireAuth, updateSubscription);
router.delete('/:id', requireAuth, deleteSubscription);

export default router;
