const { ObjectId } = require('mongodb');
const bcrypt = require('bcryptjs');
const { getDB } = require('../config/db');
const { getAuth } = require('../lib/auth');
const { canManage, assignableRoles } = require('../lib/roleHierarchy');

function hierarchyGuard(res, actorRole, targetRole, context = 'manage') {
    if (!canManage(actorRole, targetRole)) {
        res.status(403).json({
            success: false,
            message: `Access denied. You cannot ${context} a user with role "${targetRole}".`
        });
        return true;
    }
    return false;
}

function getDuplicateConflictMessage(error) {
    if (!error || error.code !== 11000) return null;
    const keyPattern = error.keyPattern || {};
    const keyValue = error.keyValue || {};
    if (Object.prototype.hasOwnProperty.call(keyPattern, 'email') || Object.prototype.hasOwnProperty.call(keyValue, 'email')) {
        return 'User with this email already exists.';
    }
    if (Object.prototype.hasOwnProperty.call(keyPattern, 'employeeId') || Object.prototype.hasOwnProperty.call(keyValue, 'employeeId')) {
        return 'Employee ID already exists.';
    }
    return 'A user with that unique value already exists.';
}

const createUser = async (req, res) => {
    const db = getDB();
    let createdUserId = null;
    let assignedBranchId = null;

    try {
        const actorRole = req.sessionUser?.role;
        const { name, email, password, role, phone, address, image, branchId, employeeId, createdBy } = req.body;

        const assignedRole = role || 'staff';

        if (hierarchyGuard(res, actorRole, assignedRole, 'create')) return;

        const normalizedEmail = String(email || '').trim().toLowerCase();
        const normalizedEmployeeId = typeof employeeId === 'string' ? employeeId.trim() : '';

        const existingUser = await db.collection('users').findOne({ email: normalizedEmail });
        if (existingUser) {
            return res.status(400).json({ success: false, message: 'User with this email already exists.' });
        }

        if (normalizedEmployeeId) {
            const existingEmpId = await db.collection('users').findOne({ employeeId: normalizedEmployeeId });
            if (existingEmpId) {
                return res.status(400).json({ success: false, message: 'Employee ID already exists.' });
            }
        }

        let parsedBranchId = branchId && ObjectId.isValid(branchId) ? new ObjectId(branchId) : null;

        if (assignedRole === 'manager' && parsedBranchId) {
            const branch = await db.collection('branches').findOne({ _id: parsedBranchId });
            if (!branch) {
                return res.status(404).json({ success: false, message: 'Branch not found.' });
            }
            if (branch.manager) {
                return res.status(400).json({ success: false, message: 'This branch already has a manager assigned.' });
            }
        }

        const auth = await getAuth();

        const authResult = await auth.api.signUpEmail({
            body: { email: normalizedEmail, password, name: name || '' }
        });

        const newUserId = new ObjectId(authResult.user.id);
        createdUserId = newUserId;

        const additionalFields = {
            email: normalizedEmail,
            role: assignedRole,
            phone: Array.isArray(phone) ? phone : [phone].filter(Boolean),
            address: address || '',
            image: image || '',
            branchId: parsedBranchId,
            employeeId: normalizedEmployeeId,
            status: 'Active',
            createdBy: createdBy || 'System',
            updatedAt: new Date()
        };

        await db.collection('users').updateOne(
            { _id: newUserId },
            { $set: additionalFields }
        );

        if (assignedRole === 'manager' && parsedBranchId) {
            const claimedBranch = await db.collection('branches').findOneAndUpdate(
                {
                    _id: parsedBranchId,
                    $or: [{ manager: null }, { manager: { $exists: false } }]
                },
                {
                    $set: { manager: newUserId, updatedAt: new Date() }
                },
                { returnDocument: 'after' }
            );

            const branchAfterClaim = claimedBranch?.value || claimedBranch;
            if (!branchAfterClaim) {
                await db.collection('users').deleteOne({ _id: newUserId }).catch(() => { });
                return res.status(400).json({
                    success: false,
                    message: 'This branch already has a manager assigned.'
                });
            }

            assignedBranchId = parsedBranchId;
        }

        const finalUser = await db.collection('users').findOne({ _id: newUserId });
        const { password: _, ...userWithoutPassword } = finalUser;
        return res.status(201).json({ success: true, data: userWithoutPassword });
    } catch (error) {
        if (assignedBranchId && createdUserId) {
            await db.collection('branches').updateOne(
                { _id: assignedBranchId, manager: createdUserId },
                { $set: { manager: null, updatedAt: new Date() } }
            ).catch(() => { });
        }
        if (createdUserId) {
            await db.collection('users').deleteOne({ _id: createdUserId }).catch(() => { });
        }

        const conflictMessage = getDuplicateConflictMessage(error);
        if (conflictMessage) {
            return res.status(400).json({ success: false, message: conflictMessage });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getAllUsers = async (req, res) => {
    try {
        const db = getDB();
        const actorRole = req.sessionUser?.role;

        const users = await db.collection('users').find().toArray();
        return res.status(200).json({ success: true, data: users, actorRole });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getUserById = async (req, res) => {
    try {
        const db = getDB();
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid user ID format.' });
        }

        const user = await db.collection('users').findOne({ _id: new ObjectId(id) });
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        return res.status(200).json({ success: true, data: user });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const updateUser = async (req, res) => {
    try {
        const db = getDB();
        const actorRole = req.sessionUser?.role;
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid user ID format.' });
        }

        const userObjectId = new ObjectId(id);
        const currentUser = await db.collection('users').findOne({ _id: userObjectId });
        if (!currentUser) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        if (hierarchyGuard(res, actorRole, currentUser.role, 'update')) return;

        const { name, email, password, phone, address, image, branchId, status, role, updatedBy } = req.body;

        if (role !== undefined && role !== currentUser.role) {
            if (hierarchyGuard(res, actorRole, role, 'assign the role')) return;
        }

        let parsedBranchId = currentUser.branchId;
        if (branchId !== undefined) {
            parsedBranchId = branchId && ObjectId.isValid(branchId) ? new ObjectId(branchId) : null;
        }

        const effectiveRole = role !== undefined ? role : currentUser.role;
        const isAssigningNewManager =
            effectiveRole === 'manager' &&
            parsedBranchId &&
            (currentUser.role !== 'manager' || String(parsedBranchId) !== String(currentUser.branchId));

        if (isAssigningNewManager) {
            const claimedBranch = await db.collection('branches').findOneAndUpdate(
                {
                    _id: parsedBranchId,
                    $or: [
                        { manager: null },
                        { manager: { $exists: false } },
                        { manager: userObjectId }
                    ]
                },
                {
                    $set: { manager: userObjectId, updatedAt: new Date() }
                },
                { returnDocument: 'after' }
            );

            const branchAfterClaim = claimedBranch?.value || claimedBranch;
            if (!branchAfterClaim) {
                return res.status(400).json({
                    success: false,
                    message: 'This branch already has a manager assigned.'
                });
            }
        }

        const updates = { updatedAt: new Date() };
        if (name !== undefined) updates.name = name;
        if (email !== undefined) updates.email = String(email).trim().toLowerCase();

        if (password !== undefined && password.trim() !== '') {
            updates.password = await bcrypt.hash(password, 10);
        }

        if (phone !== undefined) updates.phone = Array.isArray(phone) ? phone : [phone].filter(Boolean);
        if (address !== undefined) updates.address = address;
        if (image !== undefined) updates.image = image;
        if (branchId !== undefined) updates.branchId = parsedBranchId;
        if (status !== undefined) updates.status = status;
        if (role !== undefined) updates.role = role;
        if (updatedBy !== undefined) updates.updatedBy = updatedBy;

        const result = await db.collection('users').findOneAndUpdate(
            { _id: userObjectId },
            { $set: updates },
            { returnDocument: 'after' }
        );

        const updatedUser = result.value || result;

        if (
            currentUser.role === 'manager' &&
            (parsedBranchId === null || String(parsedBranchId) !== String(currentUser.branchId) || effectiveRole !== 'manager')
        ) {
            await db.collection('branches').updateMany(
                { manager: userObjectId, ...(parsedBranchId ? { _id: { $ne: parsedBranchId } } : {}) },
                { $set: { manager: null, updatedAt: new Date() } }
            );
        }

        return res.status(200).json({ success: true, data: updatedUser });
    } catch (error) {
        const conflictMessage = getDuplicateConflictMessage(error);
        if (conflictMessage) {
            return res.status(400).json({ success: false, message: conflictMessage });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
};

const updateUserRole = async (req, res) => {
    try {
        const db = getDB();
        const actorRole = req.sessionUser?.role;
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid user ID format.' });
        }

        const userObjectId = new ObjectId(id);
        const currentUser = await db.collection('users').findOne({ _id: userObjectId });
        if (!currentUser) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        if (hierarchyGuard(res, actorRole, currentUser.role, 'change the role of')) return;

        const { role, updatedBy } = req.body;

        if (role && hierarchyGuard(res, actorRole, role, 'assign the role')) return;

        const allowed = assignableRoles(actorRole);
        if (role && !allowed.includes(role)) {
            return res.status(403).json({
                success: false,
                message: `You are not permitted to assign the role "${role}".`
            });
        }

        if (role === 'manager' && currentUser.branchId && currentUser.role !== 'manager') {
            const targetBranchId = new ObjectId(currentUser.branchId);
            const claimedBranch = await db.collection('branches').findOneAndUpdate(
                {
                    _id: targetBranchId,
                    $or: [
                        { manager: null },
                        { manager: { $exists: false } },
                        { manager: userObjectId }
                    ]
                },
                {
                    $set: { manager: userObjectId, updatedAt: new Date() }
                },
                { returnDocument: 'after' }
            );

            const branchAfterClaim = claimedBranch?.value || claimedBranch;
            if (!branchAfterClaim) {
                return res.status(400).json({
                    success: false,
                    message: 'This branch already has a manager assigned.'
                });
            }
        }

        const updates = { updatedAt: new Date() };
        if (role !== undefined) updates.role = role;
        if (updatedBy !== undefined) updates.updatedBy = updatedBy;

        const result = await db.collection('users').findOneAndUpdate(
            { _id: userObjectId },
            { $set: updates },
            { returnDocument: 'after' }
        );

        const updatedUser = result.value || result;

        if (currentUser.role === 'manager' && role && role !== 'manager') {
            await db.collection('branches').updateMany(
                { manager: userObjectId },
                { $set: { manager: null, updatedAt: new Date() } }
            );
        }

        return res.status(200).json({ success: true, data: updatedUser });
    } catch (error) {
        const conflictMessage = getDuplicateConflictMessage(error);
        if (conflictMessage) {
            return res.status(400).json({ success: false, message: conflictMessage });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
};

const deleteUser = async (req, res) => {
    try {
        const db = getDB();
        const actorRole = req.sessionUser?.role;
        const { id } = req.params;
        const { deletedBy } = req.body;

        if (!ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid user ID format.' });
        }

        const userObjectId = new ObjectId(id);
        const userToDelete = await db.collection('users').findOne({ _id: userObjectId });
        if (!userToDelete) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        if (hierarchyGuard(res, actorRole, userToDelete.role, 'delete')) return;

        const removedResult = await db.collection('users').findOneAndDelete({ _id: userObjectId });
        const removedUser = removedResult?.value || removedResult;
        if (!removedUser) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        const deletedRecord = {
            ...removedUser,
            deletedAt: new Date(),
            deletedBy: deletedBy || 'System'
        };

        await db.collection('deleted_users').insertOne(deletedRecord);

        await db.collection('branches').updateMany(
            { manager: userObjectId },
            { $set: { manager: null, updatedAt: new Date() } }
        );

        return res.status(200).json({ success: true, message: 'User deleted and archived successfully.' });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = {
    createUser,
    getAllUsers,
    getUserById,
    updateUser,
    updateUserRole,
    deleteUser
};