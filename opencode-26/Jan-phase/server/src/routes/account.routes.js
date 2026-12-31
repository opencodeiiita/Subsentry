import { Router } from 'express';
import { deleteAccountData } from '../controllers/account.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

router.delete('/data', requireAuth, deleteAccountData);

export default router;
