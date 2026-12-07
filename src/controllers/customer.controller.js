const { ObjectId } = require('mongodb');
const { getDB } = require('../config/db');

const toOid = (val) => {
    if (!val) return null;
    const str = typeof val === 'string' ? val.trim() : String(val);
    return ObjectId.isValid(str) ? new ObjectId(str) : null;
};

const lookupCustomer = async (req, res) => {
    try {
        const db = getDB();
        const { q = '' } = req.query;
        const term = String(q).trim();

        if (!term) {
            return res.status(400).json({ success: false, message: 'Provide a phone number or email to search.' });
        }

        const customer = await db.collection('customers').findOne({
            $or: [{ email: term }, { phone: term }]
        });

        if (!customer) {
            return res.status(200).json({ success: true, found: false, data: null });
        }

        const recentOrders = await db.collection('orders')
            .find({ customerId: customer._id })
            .sort({ createdAt: -1 })
            .limit(5)
            .toArray();

        return res.status(200).json({ success: true, found: true, data: { ...customer, recentOrders } });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getAllCustomers = async (req, res) => {
    try {
        const db = getDB();
        const { search = '', page = 1, limit = 20, sortBy = 'createdAt', order = 'desc' } = req.query;
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
        const skip = (pageNum - 1) * limitNum;

        const query = search
            ? {
                $or: [
                    { name: { $regex: search, $options: 'i' } },
                    { email: { $regex: search, $options: 'i' } },
                    { phone: { $regex: search, $options: 'i' } }
                ]
            }
            : {};

        const sortOrder = order === 'asc' ? 1 : -1;
        const allowedSortFields = ['createdAt', 'totalSpent', 'totalOrders', 'name'];
        const sortField = allowedSortFields.includes(sortBy) ? sortBy : 'createdAt';

        const total = await db.collection('customers').countDocuments(query);
        const customers = await db.collection('customers')
            .find(query)
            .sort({ [sortField]: sortOrder })
            .skip(skip)
            .limit(limitNum)
            .toArray();

        return res.status(200).json({
            success: true,
            data: customers,
            pagination: { total, totalPages: Math.ceil(total / limitNum), currentPage: pageNum, limit: limitNum }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getCustomerById = async (req, res) => {
    try {
        const db = getDB();
        const { id } = req.params;
        const customerObjId = toOid(id);

        if (!customerObjId) {
            return res.status(400).json({ success: false, message: 'Invalid customer ID.' });
        }

        const customer = await db.collection('customers').findOne({ _id: customerObjId });
        if (!customer) {
            return res.status(404).json({ success: false, message: 'Customer not found.' });
        }

        const orders = await db.collection('orders')
            .find({ customerId: customerObjId })
            .sort({ createdAt: -1 })
            .toArray();

        return res.status(200).json({ success: true, data: { ...customer, orders } });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const updateCustomer = async (req, res) => {
    try {
        const db = getDB();
        const { id } = req.params;
        const customerObjId = toOid(id);

        if (!customerObjId) {
            return res.status(400).json({ success: false, message: 'Invalid customer ID.' });
        }

        const { name, phone, address } = req.body;
        const updates = { updatedAt: new Date() };
        if (name !== undefined) updates.name = String(name).trim();
        if (phone !== undefined) updates.phone = String(phone).trim();
        if (address !== undefined) updates.address = String(address).trim();

        const result = await db.collection('customers').findOneAndUpdate(
            { _id: customerObjId },
            { $set: updates },
            { returnDocument: 'after' }
        );

        if (!result) {
            return res.status(404).json({ success: false, message: 'Customer not found.' });
        }

        return res.status(200).json({ success: true, data: result });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = { lookupCustomer, getAllCustomers, getCustomerById, updateCustomer };
