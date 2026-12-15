import { Router } from 'express';
import { getRules, updateRules, getUpcoming } from '../controllers/alerts.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

router.use(requireAuth);

// Rules Management
router.get('/rules', getRules);
router.post('/rules', updateRules);

// Upcoming Renewals (based on rules)
router.get('/upcoming', getUpcoming);

export default router;
