const { ObjectId } = require('mongodb');
const { getDB } = require('../config/db');

const FALLBACK_IMAGE_URL = 'https://i.ibb.co.com/JwgTBWgB/freshmart-logo.jpg';

const TOP_ROLES = new Set(['owner', 'superadmin', 'admin']);
const BRANCH_ROLES = new Set(['manager', 'cashier']);

const toOid = (val) => {
    if (!val) return null;
    const str = typeof val === 'string' ? val.trim() : String(val);
    return ObjectId.isValid(str) ? new ObjectId(str) : null;
};

const generateOrderNumber = () => {
    const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const rand = Math.floor(1000 + Math.random() * 9000);
    return `ORD-${datePart}-${rand}`;
};

const normalizeVariantData = (source = {}) => {
    const rawAttributes =
        Array.isArray(source?.variantAttributes) && source.variantAttributes.length > 0
            ? source.variantAttributes
            : Array.isArray(source?.attributes) ? source.attributes : [];

    const variantAttributes = rawAttributes
        .map(attr => {
            const variantName = String(attr?.variantName ?? attr?.attributeType ?? '').trim();
            const variantValue = String(attr?.variantValue ?? attr?.attributeValue ?? '').trim();
            if (!variantName && !variantValue) return null;
            return { variantName, variantValue };
        })
        .filter(Boolean);

    const variantLabel =
        String(source?.variantLabel || '').trim() ||
        variantAttributes.map(a => a.variantValue).filter(Boolean).join(' • ');

    return { variantAttributes, variantLabel };
};

const createOrder = async (req, res) => {
    const appliedDeductions = [];

    const rollback = async (db) => {
        for (let i = appliedDeductions.length - 1; i >= 0; i--) {
            const d = appliedDeductions[i];
            await db.collection(d.collection).updateOne(
                d.filter,
                { $inc: { stock: d.quantity }, $set: { isStockDepleted: false, updatedAt: new Date() } }
            );
        }
    };

    try {
        const db = getDB();
        const sessionUser = req.sessionUser;

        if (!sessionUser) {
            return res.status(401).json({ success: false, message: 'Authentication required.' });
        }
        if (sessionUser.role !== 'cashier') {
            return res.status(403).json({ success: false, message: 'Only cashiers can create orders.' });
        }

        const {
            customer,
            customerId,
            items,
            discountPercentage = 0,
            vatPercentage = 0,
            initialPayment = 0,
            paymentMethod = 'Cash',
            paymentReference = '',
            note = ''
        } = req.body;

        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ success: false, message: 'Order items cannot be empty.' });
        }

        const cashierObjId = toOid(sessionUser.id || sessionUser._id);
        const cashierDoc = cashierObjId
            ? await db.collection('users').findOne({ _id: cashierObjId })
            : await db.collection('users').findOne({ email: String(sessionUser.email || '').trim() });

        if (!cashierDoc || cashierDoc.role !== 'cashier' || String(cashierDoc.status || '').toLowerCase() !== 'active') {
            return res.status(403).json({ success: false, message: 'Active cashier account required.' });
        }

        const resolvedBranchId = toOid(cashierDoc.branchId) || toOid(sessionUser.branchId);
        if (!resolvedBranchId) {
            return res.status(403).json({ success: false, message: 'Cashier is not assigned to any branch.' });
        }

        const branchDoc = await db.collection('branches').findOne({ _id: resolvedBranchId });
        const resolvedBranchName = branchDoc?.name || '';

        const processedItems = [];

        for (const rawItem of items) {
            const quantity = Number(rawItem.quantity || 0);
            const variantSku = String(rawItem.variantSku || '').trim();
            const productType = rawItem.productType === 'custom' ? 'custom' : 'standard';

            if (!variantSku || quantity <= 0 || !Number.isInteger(quantity)) {
                await rollback(db);
                return res.status(400).json({ success: false, message: `Invalid item: ${variantSku || 'unknown'}` });
            }

            if (productType === 'custom') {
                const recordObjId = toOid(rawItem._id);
                const filter = recordObjId
                    ? { branchId: resolvedBranchId, _id: recordObjId, stock: { $gte: quantity } }
                    : { branchId: resolvedBranchId, variantSku, stock: { $gte: quantity } };

                const doc = await db.collection('branch_explicit_products').findOneAndUpdate(
                    filter,
                    [{ $set: { stock: { $subtract: ['$stock', quantity] }, isStockDepleted: { $eq: [{ $subtract: ['$stock', quantity] }, 0] }, updatedAt: new Date() } }],
                    { returnDocument: 'after' }
                );

                if (!doc) { await rollback(db); return res.status(400).json({ success: false, message: `Insufficient stock: ${variantSku}` }); }
                appliedDeductions.push({ collection: 'branch_explicit_products', filter: { _id: doc._id }, quantity });

                const { variantAttributes, variantLabel } = normalizeVariantData(doc);
                const unitPrice = Number(doc.pricePerPiece ?? 0);
                processedItems.push({
                    recordId: doc._id, productId: doc._id, productType: 'custom',
                    productName: doc.productName || 'Custom Product',
                    variantSku: doc.variantSku, variantAttributes, variantLabel,
                    image: (Array.isArray(doc.images) && doc.images[0]) || FALLBACK_IMAGE_URL,
                    unitPrice, quantity, lineTotal: Number((unitPrice * quantity).toFixed(2))
                });
            } else {
                const recordObjId = toOid(rawItem._id);
                const filter = recordObjId
                    ? { branchId: resolvedBranchId, _id: recordObjId, stock: { $gte: quantity } }
                    : { branchId: resolvedBranchId, variantSku, stock: { $gte: quantity } };

                const invDoc = await db.collection('branch_inventories').findOneAndUpdate(
                    filter,
                    [{ $set: { stock: { $subtract: ['$stock', quantity] }, isStockDepleted: { $eq: [{ $subtract: ['$stock', quantity] }, 0] }, updatedAt: new Date() } }],
                    { returnDocument: 'after' }
                );

                if (!invDoc) { await rollback(db); return res.status(400).json({ success: false, message: `Insufficient stock: ${variantSku}` }); }
                appliedDeductions.push({ collection: 'branch_inventories', filter: { _id: invDoc._id }, quantity });

                const productObjId = toOid(invDoc.productId);
                const mainProd = productObjId ? await db.collection('main_products').findOne({ _id: productObjId }) : null;
                const variantDoc = productObjId
                    ? await db.collection('product_variants').findOne({ productId: productObjId, variantSku: invDoc.variantSku })
                    : null;

                const { variantAttributes, variantLabel } = normalizeVariantData(variantDoc || invDoc);
                const unitPrice = Number(invDoc.pricePerPiece ?? variantDoc?.pricePerPiece ?? mainProd?.pieceValue ?? 0);
                const productName = invDoc.productName || mainProd?.name || 'Warehouse Product';
                const image = (Array.isArray(invDoc.images) && invDoc.images[0]) || (Array.isArray(mainProd?.images) && mainProd.images[0]) || FALLBACK_IMAGE_URL;

                processedItems.push({
                    recordId: invDoc._id, productId: productObjId || null, productType: 'standard',
                    productName, variantSku: invDoc.variantSku, variantAttributes, variantLabel,
                    image, unitPrice, quantity, lineTotal: Number((unitPrice * quantity).toFixed(2))
                });
            }
        }

        const parsedDiscount = Math.max(0, Number(discountPercentage) || 0);
        const parsedVat = Math.max(0, Number(vatPercentage) || 0);
        const subtotal = Number(processedItems.reduce((s, i) => s + i.lineTotal, 0).toFixed(2));
        const discountAmount = Number(((subtotal * parsedDiscount) / 100).toFixed(2));
        const taxableAmount = Number(Math.max(0, subtotal - discountAmount).toFixed(2));
        const vatAmount = Number(((taxableAmount * parsedVat) / 100).toFixed(2));
        const totalBill = Number((taxableAmount + vatAmount).toFixed(2));

        const paid = Math.min(Math.max(0, Number(initialPayment) || 0), totalBill);
        const balanceDue = Number((totalBill - paid).toFixed(2));
        const paymentStatus = paid === 0 ? 'unpaid' : balanceDue === 0 ? 'paid' : 'partial';

        const customerObjId = toOid(customerId);
        const customerSnapshot = {
            name: String(customer?.name || '').trim(),
            email: String(customer?.email || '').trim(),
            phone: String(customer?.phone || '').trim(),
            address: String(customer?.address || '').trim()
        };

        const now = new Date();
        const orderNumber = generateOrderNumber();

        const orderDoc = {
            orderNumber,
            branchId: resolvedBranchId,
            branchName: resolvedBranchName,
            branchAddress: branchDoc?.address || '',
            branchCity: branchDoc?.city || '',
            branchPhones: Array.isArray(branchDoc?.phones) ? branchDoc.phones : [],
            cashierId: cashierDoc._id,
            cashierName: cashierDoc.name || '',
            cashierEmployeeId: cashierDoc.employeeId || '',
            cashierEmail: cashierDoc.email || '',
            customerId: customerObjId || null,
            customerSnapshot,
            itemCount: processedItems.length,
            totalQuantity: processedItems.reduce((s, i) => s + i.quantity, 0),
            subtotal,
            discountPercentage: parsedDiscount,
            discountAmount,
            vatPercentage: parsedVat,
            vatAmount,
            totalBill,
            amountPaid: paid,
            balanceDue,
            paymentStatus,
            note: String(note || '').trim(),
            createdAt: now,
            updatedAt: now
        };

        const orderResult = await db.collection('orders').insertOne(orderDoc);
        const orderId = orderResult.insertedId;

        const itemDocs = processedItems.map(item => ({
            ...item,
            orderId,
            branchId: resolvedBranchId,
            createdAt: now
        }));
        await db.collection('order_items').insertMany(itemDocs);

        if (paid > 0) {
            await db.collection('order_payments').insertOne({
                orderId,
                branchId: resolvedBranchId,
                cashierId: cashierDoc._id,
                cashierName: cashierDoc.name || '',
                amount: paid,
                method: paymentMethod || 'Cash',
                reference: String(paymentReference || '').trim(),
                note: 'Initial payment at checkout',
                createdAt: now
            });
        }

        if (customerObjId) {
            await db.collection('customers').updateOne(
                { _id: customerObjId },
                { $inc: { totalOrders: 1, totalSpent: totalBill }, $set: { updatedAt: now } }
            );
        } else if (customerSnapshot.email || customerSnapshot.phone) {
            const lookupQuery = [];
            if (customerSnapshot.email) lookupQuery.push({ email: customerSnapshot.email });
            if (customerSnapshot.phone) lookupQuery.push({ phone: customerSnapshot.phone });

            const existingCustomer = await db.collection('customers').findOne({ $or: lookupQuery });
            if (existingCustomer) {
                await db.collection('customers').updateOne(
                    { _id: existingCustomer._id },
                    {
                        $inc: { totalOrders: 1, totalSpent: totalBill },
                        $set: {
                            name: customerSnapshot.name || existingCustomer.name,
                            address: customerSnapshot.address || existingCustomer.address,
                            updatedAt: now
                        }
                    }
                );
                await db.collection('orders').updateOne({ _id: orderId }, { $set: { customerId: existingCustomer._id } });
            } else {
                const newCustomer = {
                    name: customerSnapshot.name,
                    email: customerSnapshot.email,
                    phone: customerSnapshot.phone,
                    address: customerSnapshot.address,
                    branchId: resolvedBranchId,
                    totalOrders: 1,
                    totalSpent: totalBill,
                    createdAt: now,
                    updatedAt: now
                };
                const custResult = await db.collection('customers').insertOne(newCustomer);
                await db.collection('orders').updateOne({ _id: orderId }, { $set: { customerId: custResult.insertedId } });
            }
        }

        const finalOrder = await db.collection('orders').findOne({ _id: orderId });
        const finalItems = await db.collection('order_items').find({ orderId }).toArray();

        return res.status(201).json({
            success: true,
            message: 'Order created successfully.',
            data: { ...finalOrder, items: finalItems }
        });
    } catch (error) {
        const db = getDB();
        await rollback(db).catch(() => {});
        return res.status(500).json({ success: false, message: error.message });
    }
};

const addPayment = async (req, res) => {
    try {
        const db = getDB();
        const { orderId } = req.params;
        const { amount, method = 'Cash', reference = '', note = '' } = req.body;
        const sessionUser = req.sessionUser;

        if (!sessionUser) return res.status(401).json({ success: false, message: 'Authentication required.' });

        const orderObjId = toOid(orderId);
        if (!orderObjId) return res.status(400).json({ success: false, message: 'Invalid order ID.' });

        const order = await db.collection('orders').findOne({ _id: orderObjId });
        if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });
        if (order.paymentStatus === 'paid') return res.status(400).json({ success: false, message: 'Order is already fully paid.' });

        const payAmount = Number(amount || 0);
        if (payAmount <= 0) return res.status(400).json({ success: false, message: 'Payment amount must be greater than 0.' });

        const maxAllowed = Number((order.balanceDue).toFixed(2));
        const actualPay = Math.min(payAmount, maxAllowed);

        const cashierObjId = toOid(sessionUser.id || sessionUser._id);
        const cashierDoc = cashierObjId ? await db.collection('users').findOne({ _id: cashierObjId }) : null;
        const now = new Date();

        await db.collection('order_payments').insertOne({
            orderId: orderObjId,
            branchId: order.branchId,
            cashierId: cashierDoc?._id || cashierObjId,
            cashierName: cashierDoc?.name || sessionUser.name || '',
            amount: actualPay,
            method: method || 'Cash',
            reference: String(reference || '').trim(),
            note: String(note || '').trim(),
            createdAt: now
        });

        const newAmountPaid = Number((order.amountPaid + actualPay).toFixed(2));
        const newBalanceDue = Number((order.totalBill - newAmountPaid).toFixed(2));
        const newStatus = newBalanceDue <= 0 ? 'paid' : 'partial';

        await db.collection('orders').updateOne(
            { _id: orderObjId },
            { $set: { amountPaid: newAmountPaid, balanceDue: newBalanceDue, paymentStatus: newStatus, updatedAt: now } }
        );

        const updatedOrder = await db.collection('orders').findOne({ _id: orderObjId });
        const payments = await db.collection('order_payments').find({ orderId: orderObjId }).sort({ createdAt: 1 }).toArray();

        return res.status(200).json({ success: true, message: 'Payment recorded.', data: { ...updatedOrder, payments } });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getOrderById = async (req, res) => {
    try {
        const db = getDB();
        const { orderId } = req.params;
        const sessionUser = req.sessionUser;

        if (!sessionUser) return res.status(401).json({ success: false, message: 'Authentication required.' });

        const orderObjId = toOid(orderId);
        const query = orderObjId
            ? { $or: [{ _id: orderObjId }, { orderNumber: orderId }] }
            : { orderNumber: orderId };

        const order = await db.collection('orders').findOne(query);
        if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });

        const role = sessionUser.role;
        if (BRANCH_ROLES.has(role)) {
            const userObjId = toOid(sessionUser.id || sessionUser._id);
            const userDoc = userObjId ? await db.collection('users').findOne({ _id: userObjId }) : null;
            const userBranchId = toOid(userDoc?.branchId);
            if (!userBranchId || String(userBranchId) !== String(order.branchId)) {
                return res.status(403).json({ success: false, message: 'Access denied. You can only view orders from your branch.' });
            }
        }

        const items = await db.collection('order_items').find({ orderId: order._id }).toArray();
        const payments = await db.collection('order_payments').find({ orderId: order._id }).sort({ createdAt: 1 }).toArray();

        return res.status(200).json({ success: true, data: { ...order, items, payments } });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getAllOrders = async (req, res) => {
    try {
        const db = getDB();
        const sessionUser = req.sessionUser;

        if (!sessionUser) return res.status(401).json({ success: false, message: 'Authentication required.' });

        const role = sessionUser.role;
        const { branchId, paymentStatus, search = '', page = 1, limit = 20 } = req.query;
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
        const skip = (pageNum - 1) * limitNum;

        let query = {};

        if (TOP_ROLES.has(role)) {
            const branchObjId = toOid(branchId);
            if (branchObjId) query.branchId = branchObjId;
        } else if (BRANCH_ROLES.has(role)) {
            const userObjId = toOid(sessionUser.id || sessionUser._id);
            const userDoc = userObjId ? await db.collection('users').findOne({ _id: userObjId }) : null;
            const userBranchId = toOid(userDoc?.branchId || sessionUser.branchId);
            if (!userBranchId) return res.status(403).json({ success: false, message: 'User not assigned to any branch.' });
            query.branchId = userBranchId;
        } else {
            return res.status(403).json({ success: false, message: 'Access denied.' });
        }

        if (paymentStatus) query.paymentStatus = paymentStatus;

        const term = String(search).trim();
        if (term) {
            query.$or = [
                { orderNumber: { $regex: term, $options: 'i' } },
                { 'customerSnapshot.email': { $regex: term, $options: 'i' } },
                { 'customerSnapshot.phone': { $regex: term, $options: 'i' } },
                { 'customerSnapshot.name': { $regex: term, $options: 'i' } },
                { cashierName: { $regex: term, $options: 'i' } },
            ];
        }

        const total = await db.collection('orders').countDocuments(query);

        const orders = await db.collection('orders').aggregate([
            { $match: query },
            { $sort: { createdAt: -1 } },
            { $skip: skip },
            { $limit: limitNum },
            {
                $lookup: {
                    from: 'order_items',
                    localField: '_id',
                    foreignField: 'orderId',
                    as: '_items'
                }
            },
            {
                $addFields: {
                    itemCount: {
                        $cond: [
                            { $gt: ['$itemCount', null] },
                            '$itemCount',
                            { $size: '$_items' }
                        ]
                    },
                    totalQuantity: {
                        $cond: [
                            { $gt: ['$totalQuantity', null] },
                            '$totalQuantity',
                            { $sum: '$_items.quantity' }
                        ]
                    }
                }
            },
            { $project: { _items: 0 } }
        ]).toArray();

        return res.status(200).json({
            success: true,
            data: orders,
            pagination: { total, totalPages: Math.ceil(total / limitNum), currentPage: pageNum, limit: limitNum }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = { createOrder, addPayment, getOrderById, getAllOrders };
