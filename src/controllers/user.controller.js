const { ObjectId } = require('mongodb');
const { getDB } = require('../config/db');
const { getAuth } = require('../lib/auth');
const { canManage, assignableRoles } = require('../lib/roleHierarchy');

let hashPasswordFn = null;

async function getBetterAuthPasswordHasher() {
    if (hashPasswordFn) return hashPasswordFn;
    try {
        const mod = require('better-auth/crypto');
        if (typeof mod?.hashPassword === 'function') {
            hashPasswordFn = mod.hashPassword;
            return hashPasswordFn;
        }
    } catch (error) {
        console.log(error);
    }
    const esmMod = await import('better-auth/crypto');
    if (typeof esmMod?.hashPassword !== 'function') {
        throw new Error('Unable to load hashPassword from better-auth/crypto.');
    }
    hashPasswordFn = esmMod.hashPassword;
    return hashPasswordFn;
}

async function setBetterAuthCredentialPassword(db, userObjectId, plainPassword) {
    const hashPassword = await getBetterAuthPasswordHasher();
    const hashed = await hashPassword(plainPassword);
    const userIdStr = String(userObjectId);
    const now = new Date();

    const filter = {
        $or: [{ userId: userObjectId }, { userId: userIdStr }],
        providerId: 'credential'
    };

    const updateRes = await db.collection('account').updateMany(
        filter,
        { $set: { password: hashed, updatedAt: now } }
    );

    if (updateRes.matchedCount === 0) {
        await db.collection('account').insertOne({
            accountId: userIdStr,
            providerId: 'credential',
            userId: userObjectId,
            password: hashed,
            createdAt: now,
            updatedAt: now
        });
    }

    await db.collection('users').updateOne(
        { _id: userObjectId },
        { $unset: { password: '' } }
    );
}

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

function normalizePhoneList(phone) {
    if (Array.isArray(phone)) {
        return phone.map((p) => String(p || '').trim()).filter(Boolean);
    }
    return [phone].map((p) => String(p || '').trim()).filter(Boolean);
}

async function resolveSessionUserDoc(db, sessionUser) {
    if (!sessionUser) return null;
    const rawId = sessionUser.id || sessionUser._id;
    if (rawId && ObjectId.isValid(String(rawId))) {
        const byId = await db.collection('users').findOne({ _id: new ObjectId(String(rawId)) });
        if (byId) return byId;
    }
    if (sessionUser.email) {
        return db.collection('users').findOne({ email: String(sessionUser.email).trim().toLowerCase() });
    }
    return null;
}

async function verifyCurrentPassword(db, userDoc, currentPassword) {
    if (!currentPassword || typeof currentPassword !== 'string' || !userDoc?.email) {
        return false;
    }

    try {
        const auth = await getAuth();

        if (typeof auth?.api?.signInEmail === 'function') {
            const signInRes = await auth.api.signInEmail({
                body: {
                    email: String(userDoc.email).trim().toLowerCase(),
                    password: currentPassword
                },
                asResponse: false
            });

            if (signInRes && !signInRes.error && (signInRes.user || signInRes.token)) {
                return true;
            }
        }
    } catch (error) {
        console.error('[verifyCurrentPassword] Better Auth error:', error.message);
    }

    return false;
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
            phone: normalizePhoneList(phone),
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
            { $set: additionalFields, $unset: { password: '' } }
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

        const finalUser = await db.collection('users').findOne({ _id: newUserId }, { projection: { password: 0 } });
        return res.status(201).json({ success: true, data: finalUser });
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

        const users = await db.collection('users').find({}, { projection: { password: 0 } }).toArray();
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

        const user = await db.collection('users').findOne(
            { _id: new ObjectId(id) },
            { projection: { password: 0 } }
        );
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        return res.status(200).json({ success: true, data: user });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const updateMyProfile = async (req, res) => {
    try {
        if (!req.sessionUser) {
            return res.status(401).json({ success: false, message: 'Authentication required.' });
        }

        const db = getDB();
        const currentUser = await resolveSessionUserDoc(db, req.sessionUser);
        if (!currentUser) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        const {
            name,
            email,
            password,
            newPassword,
            currentPassword,
            phone,
            address,
            image
        } = req.body;

        const normalizedNewEmail = email !== undefined ? String(email).trim().toLowerCase() : undefined;
        const isChangingEmail = normalizedNewEmail !== undefined && normalizedNewEmail !== currentUser.email;

        const nextPasswordRaw = password !== undefined ? password : newPassword;
        const isChangingPassword = typeof nextPasswordRaw === 'string' && nextPasswordRaw.trim() !== '';

        if ((isChangingEmail || isChangingPassword) && !currentPassword) {
            return res.status(400).json({
                success: false,
                message: 'Current password is required to change email or password.'
            });
        }

        if (isChangingEmail || isChangingPassword) {
            const isValidCurrent = await verifyCurrentPassword(db, currentUser, currentPassword);
            if (!isValidCurrent) {
                return res.status(400).json({
                    success: false,
                    message: 'Current password is incorrect.'
                });
            }
        }

        if (isChangingPassword) {
            await setBetterAuthCredentialPassword(db, currentUser._id, nextPasswordRaw);
        }

        const updates = { updatedAt: new Date() };
        if (name !== undefined) {
            const trimmedName = String(name).trim();
            if (!trimmedName) {
                return res.status(400).json({ success: false, message: 'Name cannot be empty.' });
            }
            updates.name = trimmedName;
        }
        if (isChangingEmail) {
            if (!normalizedNewEmail) {
                return res.status(400).json({ success: false, message: 'Email cannot be empty.' });
            }
            updates.email = normalizedNewEmail;
        }
        if (phone !== undefined) updates.phone = normalizePhoneList(phone);
        if (address !== undefined) updates.address = address;
        if (image !== undefined) updates.image = image;

        const result = await db.collection('users').findOneAndUpdate(
            { _id: currentUser._id },
            { $set: updates, $unset: { password: '' } },
            { returnDocument: 'after', projection: { password: 0 } }
        );

        const updatedUser = result?.value || result;
        return res.status(200).json({ success: true, data: updatedUser });
    } catch (error) {
        const conflictMessage = getDuplicateConflictMessage(error);
        if (conflictMessage) {
            return res.status(400).json({ success: false, message: conflictMessage });
        }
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

        const { name, email, password, phone, address, image, branchId, status, role, employeeId, updatedBy } = req.body;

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

        const shouldResetPassword = typeof password === 'string' && password.trim() !== '';
        if (shouldResetPassword) {
            await setBetterAuthCredentialPassword(db, userObjectId, password);
        }

        const updates = { updatedAt: new Date() };
        if (name !== undefined) updates.name = name;
        if (email !== undefined) updates.email = String(email).trim().toLowerCase();
        if (employeeId !== undefined) updates.employeeId = typeof employeeId === 'string' ? employeeId.trim() : employeeId;
        if (phone !== undefined) updates.phone = normalizePhoneList(phone);
        if (address !== undefined) updates.address = address;
        if (image !== undefined) updates.image = image;
        if (branchId !== undefined) updates.branchId = parsedBranchId;
        if (status !== undefined) updates.status = status;
        if (role !== undefined) updates.role = role;
        if (updatedBy !== undefined) updates.updatedBy = updatedBy;

        const result = await db.collection('users').findOneAndUpdate(
            { _id: userObjectId },
            { $set: updates, $unset: { password: '' } },
            { returnDocument: 'after', projection: { password: 0 } }
        );

        const updatedUser = result?.value || result;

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
            { $set: updates, $unset: { password: '' } },
            { returnDocument: 'after', projection: { password: 0 } }
        );

        const updatedUser = result?.value || result;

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
    updateMyProfile,
    updateUser,
    updateUserRole,
    deleteUser
};