import { Router } from 'express';
import requireAuth from '../middleware/requireAuth.js';
import { deleteAccountData } from '../controllers/account.controller.js';

const router = Router();

router.delete('/data', requireAuth, deleteAccountData);

export default router;
