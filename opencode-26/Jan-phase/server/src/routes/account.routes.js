import { Router } from 'express';
import { purgeAccountData } from '../controllers/account.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

router.use(requireAuth);
router.delete('/data', purgeAccountData);

export default router;
