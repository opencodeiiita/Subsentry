import { Router } from 'express';
import {
    getRules,
    updateRules,
    getUpcoming,
    getNotifications,
    markNotificationRead,
} from '../controllers/alerts.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

// Protect all routes
router.use(requireAuth);

router.get('/rules', getRules);
router.post('/rules', updateRules);
router.get('/upcoming', getUpcoming);
router.get('/notifications', getNotifications);
router.patch('/notifications/:id/read', markNotificationRead);

export default router;
