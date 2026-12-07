const express = require('express');
const router = express.Router();
const { lookupCustomer, getAllCustomers, getCustomerById, updateCustomer } = require('../controllers/customer.controller');
const { requireSession } = require('../middleware/requireAuth');

router.use(requireSession);

router.get('/lookup', lookupCustomer);
router.get('/', getAllCustomers);
router.get('/:id', getCustomerById);
router.put('/:id', updateCustomer);

module.exports = router;
