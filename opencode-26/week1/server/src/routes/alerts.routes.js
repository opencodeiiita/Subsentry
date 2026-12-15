
import { Router } from 'express';
import {
  getRules,
  updateRules,
  getUpcoming,
} from '../controllers/alerts.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

// Protect all alert routes.
router.use(requireAuth);

// Rules Management
router.get('/rules', getRules);
router.post('/rules', updateRules);

// Upcoming Renewals
router.get('/upcoming', getUpcoming);

export default router;
