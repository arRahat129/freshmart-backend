const { ObjectId } = require('mongodb');
const { getDB } = require('../config/db');

const FALLBACK_IMAGE_URL = "https://i.ibb.co.com/JwgTBWgB/freshmart-logo.jpg";

const createMainProduct = async (req, res) => {
    const db = getDB();
    let insertedProductId = null;

    try {
        const { name, categoryId, sku, totalStock, pieceValue, costPrice, description, images, variants, createdBy } = req.body;

        const normalizedSku = String(sku || '').trim();
        if (!normalizedSku) {
            return res.status(400).json({ success: false, message: 'Product SKU is required.' });
        }

        const existingProduct = await db.collection('main_products').findOne({ sku: normalizedSku });
        if (existingProduct) {
            return res.status(400).json({ success: false, message: 'Product SKU already exists in main stock.' });
        }

        const calculatedVariantStockSum = (variants || []).reduce((acc, v) => acc + Number(v.variantStock || 0), 0);
        if (variants && variants.length > 0 && calculatedVariantStockSum !== Number(totalStock)) {
            return res.status(400).json({ success: false, message: 'Sum of all variant stocks must equal the total main stock.' });
        }

        const productImages = (images && Array.isArray(images) && images.length > 0)
            ? images
            : [FALLBACK_IMAGE_URL];

        const newMainProduct = {
            name,
            categoryId: categoryId && ObjectId.isValid(categoryId) ? new ObjectId(categoryId) : null,
            sku: normalizedSku,
            totalStock: Number(totalStock),
            pieceValue: Number(pieceValue),
            costPrice: Number(costPrice || 0),
            description: description || '',
            images: productImages,
            lowStockThreshold: Number(req.body.lowStockThreshold || 5),
            isStockDepleted: Number(totalStock) === 0,
            createdBy: createdBy || 'System',
            createdAt: new Date(),
            updatedAt: new Date()
        };

        const productResult = await db.collection('main_products').insertOne(newMainProduct);
        insertedProductId = productResult.insertedId;

        if (variants && variants.length > 0) {
            const variantDocuments = variants.map(v => ({
                productId: insertedProductId,
                productSku: normalizedSku,
                variantSku: v.variantSku,
                attributes: Array.isArray(v.attributes) ? v.attributes.map(attr => ({
                    attributeType: attr.attributeType || '',
                    attributeValue: attr.attributeValue || ''
                })) : [],
                pricePerPiece: Number(v.pricePerPiece),
                variantStock: Number(v.variantStock),
                isVariantDepleted: Number(v.variantStock) === 0,
                createdAt: new Date(),
                updatedAt: new Date()
            }));

            await db.collection('product_variants').insertMany(variantDocuments);
        }

        return res.status(201).json({
            success: true,
            message: 'Main product and variants successfully added to main stock.',
            data: { productId: insertedProductId, ...newMainProduct }
        });
    } catch (error) {
        if (insertedProductId) {
            await db.collection('product_variants').deleteMany({ productId: insertedProductId }).catch(() => { });
            await db.collection('main_products').deleteOne({ _id: insertedProductId }).catch(() => { });
        }
        if (error && error.code === 11000) {
            return res.status(400).json({ success: false, message: 'Product SKU already exists in main stock.' });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getAllMainProducts = async (req, res) => {
    try {
        const db = getDB();

        const page = parseInt(req.query.page, 10) || 1;
        const limit = parseInt(req.query.limit, 10) || 10;
        const skip = (page - 1) * limit;

        const totalProducts = await db.collection('main_products').countDocuments({});

        const products = await db.collection('main_products')
            .find({})
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .toArray();

        const productsWithVariants = await Promise.all(products.map(async (prod) => {
            const variants = await db.collection('product_variants').find({ productId: prod._id }).toArray();
            return { ...prod, variants };
        }));

        return res.status(200).json({
            success: true,
            data: productsWithVariants,
            pagination: {
                totalProducts,
                totalPages: Math.ceil(totalProducts / limit),
                currentPage: page,
                limit
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const getMainProductById = async (req, res) => {
    try {
        const db = getDB();
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid product ID.' });
        }

        const product = await db.collection('main_products').findOne({ _id: new ObjectId(id) });
        if (!product) {
            return res.status(404).json({ success: false, message: 'Product not found.' });
        }

        const variants = await db.collection('product_variants').find({ productId: product._id }).toArray();

        return res.status(200).json({ success: true, data: { ...product, variants } });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const updateMainProduct = async (req, res) => {
    try {
        const db = getDB();
        const { id } = req.params;
        const { name, categoryId, totalStock, pieceValue, description, images, variants, lowStockThreshold, updatedBy } = req.body;

        if (!ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid product ID.' });
        }

        const productObjectId = new ObjectId(id);
        const existingProduct = await db.collection('main_products').findOne({ _id: productObjectId });
        if (!existingProduct) {
            return res.status(404).json({ success: false, message: 'Product not found.' });
        }

        const targetTotalStock = totalStock !== undefined ? Number(totalStock) : existingProduct.totalStock;
        if (variants && variants.length > 0) {
            const calculatedVariantStockSum = variants.reduce((acc, v) => acc + Number(v.variantStock || 0), 0);
            if (calculatedVariantStockSum !== targetTotalStock) {
                return res.status(400).json({ success: false, message: 'Sum of all variant stocks must equal the total main stock.' });
            }
        }

        const updateFields = {
            updatedAt: new Date(),
            updatedBy: updatedBy || 'System',
            isStockDepleted: targetTotalStock === 0
        };

        if (name !== undefined) updateFields.name = name;
        if (categoryId !== undefined) updateFields.categoryId = categoryId && ObjectId.isValid(categoryId) ? new ObjectId(categoryId) : null;
        if (totalStock !== undefined) updateFields.totalStock = targetTotalStock;
        if (pieceValue !== undefined) updateFields.pieceValue = Number(pieceValue);
        if (description !== undefined) updateFields.description = description;
        if (lowStockThreshold !== undefined) updateFields.lowStockThreshold = Number(lowStockThreshold);

        if (images !== undefined && Array.isArray(images)) {
            updateFields.images = images.length > 0 ? images : [FALLBACK_IMAGE_URL];
        }

        const updatedMainResult = await db.collection('main_products').findOneAndUpdate(
            {
                _id: productObjectId,
                updatedAt: existingProduct.updatedAt
            },
            { $set: updateFields },
            { returnDocument: 'after' }
        );

        const updatedMain = updatedMainResult?.value || updatedMainResult;
        if (!updatedMain) {
            return res.status(409).json({
                success: false,
                message: 'Product was modified concurrently. Please refresh and try again.'
            });
        }

        if (variants && Array.isArray(variants)) {
            await db.collection('product_variants').deleteMany({ productId: productObjectId });
            if (variants.length > 0) {
                const variantDocuments = variants.map(v => ({
                    productId: productObjectId,
                    productSku: existingProduct.sku,
                    variantSku: v.variantSku,
                    attributes: Array.isArray(v.attributes) ? v.attributes.map(attr => ({
                        attributeType: attr.attributeType || '',
                        attributeValue: attr.attributeValue || ''
                    })) : [],
                    pricePerPiece: Number(v.pricePerPiece),
                    variantStock: Number(v.variantStock),
                    isVariantDepleted: Number(v.variantStock) === 0,
                    createdAt: new Date(),
                    updatedAt: new Date()
                }));
                await db.collection('product_variants').insertMany(variantDocuments);
            }
        }

        const updatedVariants = await db.collection('product_variants').find({ productId: productObjectId }).toArray();

        return res.status(200).json({ success: true, message: 'Product successfully updated.', data: { ...updatedMain, variants: updatedVariants } });
    } catch (error) {
        if (error && error.code === 11000) {
            return res.status(400).json({ success: false, message: 'Duplicate variant SKU conflict.' });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
};

const deleteMainProduct = async (req, res) => {
    try {
        const db = getDB();
        const { id } = req.params;

        if (!ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid product ID.' });
        }

        const productObjectId = new ObjectId(id);
        const deletedResult = await db.collection('main_products').findOneAndDelete({ _id: productObjectId });
        const deletedProduct = deletedResult?.value || deletedResult;
        if (!deletedProduct) {
            return res.status(404).json({ success: false, message: 'Product not found.' });
        }

        await db.collection('product_variants').deleteMany({ productId: productObjectId });

        return res.status(200).json({ success: true, message: 'Product and associated variants deleted successfully from main stock.' });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

module.exports = {
    createMainProduct,
    getAllMainProducts,
    getMainProductById,
    updateMainProduct,
    deleteMainProduct
};