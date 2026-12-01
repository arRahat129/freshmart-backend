const { ObjectId } = require('mongodb');
const { getDB } = require('../config/db');

const createCategory = async (req, res) => {
    try {
        const db = getDB();
        const { name, slug, description, createdBy } = req.body;

        const normalizedName = String(name || '').trim();
        if (!normalizedName) {
            return res.status(400).json({ success: false, message: 'Category name is required.' });
        }

        const normalizedSlug = String(slug || normalizedName)
            .trim()
            .toLowerCase()
            .replace(/\s+/g, '-');

        const existingCategory = await db.collection('categories').findOne({ slug: normalizedSlug });
        if (existingCategory) {
            return res.status(400).json({ success: false, message: 'Category slug already exists.' });
        }

        const newCategory = {
            name: normalizedName,
            slug: normalizedSlug,
            description: description || '',
            createdBy: createdBy || 'System',
            createdAt: new Date(),
            updatedAt: new Date()
        };

        const result = await db.collection('categories').insertOne(newCategory);
        return res.status(201).json({ success: true, message: 'Category created successfully.', data: { categoryId: result.insertedId, ...newCategory } });
    } catch (error) {
        if (error && error.code === 11000) {
            return res.status(400).json({ success: false, message: 'Category slug already exists.' });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getAllCategories = async (req, res) => {
    try {
        const db = getDB();
        const categories = await db.collection('categories').find({}).toArray();
        return res.status(200).json({ success: true, data: categories });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const deleteCategory = async (req, res) => {
    try {
        const db = getDB();
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid category ID.' });
        }

        const deleted = await db.collection('categories').findOneAndDelete({ _id: new ObjectId(id) });
        const deletedDoc = deleted?.value || deleted;
        if (!deletedDoc) {
            return res.status(404).json({ success: false, message: 'Category not found.' });
        }

        return res.status(200).json({ success: true, message: 'Category deleted successfully.' });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const createVariantAttribute = async (req, res) => {
    try {
        const db = getDB();
        const { attributeName, values, createdBy } = req.body;

        const normalizedName = String(attributeName || '').trim();
        if (!normalizedName) {
            return res.status(400).json({ success: false, message: 'Variant attribute name is required.' });
        }

        const existingAttr = await db.collection('variant_attributes').findOne({ attributeName: normalizedName });
        if (existingAttr) {
            return res.status(400).json({ success: false, message: 'Variant attribute name already exists.' });
        }

        const newAttr = {
            attributeName: normalizedName,
            values: Array.isArray(values) ? values : [],
            createdBy: createdBy || 'System',
            createdAt: new Date(),
            updatedAt: new Date()
        };

        const result = await db.collection('variant_attributes').insertOne(newAttr);
        return res.status(201).json({ success: true, message: 'Variant attribute configured successfully.', data: { attributeId: result.insertedId, ...newAttr } });
    } catch (error) {
        if (error && error.code === 11000) {
            return res.status(400).json({ success: false, message: 'Variant attribute name already exists.' });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getAllVariantAttributes = async (req, res) => {
    try {
        const db = getDB();
        const attributes = await db.collection('variant_attributes').find({}).toArray();
        return res.status(200).json({ success: true, data: attributes });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const deleteVariantAttribute = async (req, res) => {
    try {
        const db = getDB();
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid attribute ID.' });
        }

        const deleted = await db.collection('variant_attributes').findOneAndDelete({ _id: new ObjectId(id) });
        const deletedDoc = deleted?.value || deleted;
        if (!deletedDoc) {
            return res.status(404).json({ success: false, message: 'Variant attribute deleted successfully.' });
        }

        return res.status(200).json({ success: true, message: 'Variant attribute deleted successfully.' });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = {
    createCategory,
    getAllCategories,
    deleteCategory,
    createVariantAttribute,
    getAllVariantAttributes,
    deleteVariantAttribute
};