import { Router } from 'express';
import { deleteAccountData } from '../controllers/account.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

router.use(requireAuth);

router.delete('/data', deleteAccountData);

export default router;
