const express = require('express');
const router = express.Router();
const { createOrder, addPayment, getOrderById, getAllOrders } = require('../controllers/order.controller');
const { requireSession } = require('../middleware/requireAuth');

router.use(requireSession);

router.post('/', createOrder);
router.get('/', getAllOrders);
router.get('/:orderId', getOrderById);
router.post('/:orderId/payments', addPayment);

module.exports = router;
