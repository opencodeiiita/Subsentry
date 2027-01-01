import { Router } from 'express';
import { purgeAccountData } from '../controllers/account.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

// Every account route acts on the signed-in user's own data.
router.use(requireAuth);

router.delete('/data', purgeAccountData);

export default router;
