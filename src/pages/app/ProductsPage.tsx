import { ImageIcon, Package, Plus, Search } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Button } from '../../components/ui/Button';
import {
  AlertBanner,
  Card,
  EmptyState,
  ErrorState,
  LoadingSkeleton,
  PageHeader,
} from '../../components/ui/Feedback';
import { CheckboxField, FormField, Input, Select } from '../../components/ui/FormControls';
import { Modal } from '../../components/ui/Modal';
import { useToast } from '../../components/ui/ToastProvider';
import { useAuth } from '../../contexts/AuthContext';
import {
  createProduct,
  createProductCategory,
  fetchProductCategories,
  fetchProducts,
  updateProduct,
  updateProductCategory,
  type ProductCategory,
  type ProductItem,
} from '../../lib/commerce-api';
import { getFriendlyApiError } from '../../lib/error-messages';
import { formatMoney, formatQty } from '../../lib/format';
import { canMembershipAccess } from '../../lib/permissions';
import { useWorkspaceEventTick } from '../../lib/workspace-events';

function isValidClientHttpsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function ProductThumbnail({ imageUrl, name }: { imageUrl?: string | null; name: string }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = Boolean(imageUrl && failedUrl === imageUrl);

  if (!imageUrl || failed) {
    return (
      <div
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#E4E4E7] bg-[#F4F5F7] text-[#71717A]"
        aria-hidden="true"
      >
        <Package className="h-4 w-4" />
      </div>
    );
  }

  return (
    <div className="h-10 w-10 shrink-0 overflow-hidden rounded-lg border border-[#E4E4E7] bg-[#F4F5F7]">
      <img
        src={imageUrl}
        alt={name}
        referrerPolicy="no-referrer"
        className="h-full w-full object-cover"
        onError={() => setFailedUrl(imageUrl)}
      />
    </div>
  );
}

export default function ProductsPage() {
  const { accessToken, activeMembership } = useAuth();
  const { pushToast } = useToast();

  const canManage = canMembershipAccess(activeMembership, 'products.manage');
  const canViewCost = canMembershipAccess(activeMembership, 'products.view_cost');
  const isReadOnly =
    activeMembership?.subscriptionStatus === 'read_only' ||
    activeMembership?.subscriptionStatus === 'cancelled';

  const workspaceTick = useWorkspaceEventTick(activeMembership?.businessId, ['inventory', 'sales']);

  const [categories, setCategories] = useState<ProductCategory[]>([]);
  const [products, setProducts] = useState<ProductItem[]>([]);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [lowStockOnly, setLowStockOnly] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  // Create / Edit Product modal state
  const [productModalOpen, setProductModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<ProductItem | null>(null);
  const [pName, setPName] = useState('');
  const [pCategoryId, setPCategoryId] = useState('');
  const [pSku, setPSku] = useState('');
  const [pBarcode, setPBarcode] = useState('');
  const [pUnit, setPUnit] = useState('pcs');
  const [pImageUrl, setPImageUrl] = useState('');
  const [pSellingPrice, setPSellingPrice] = useState('');
  const [pCostPrice, setPCostPrice] = useState('0');
  const [pOpeningStock, setPOpeningStock] = useState('0');
  const [pReorderLevel, setPReorderLevel] = useState('5');
  const [pTaxExempt, setPTaxExempt] = useState(false);
  const [pIsActive, setPIsActive] = useState(true);
  const [pFormError, setPFormError] = useState<string | null>(null);
  const [savingProduct, setSavingProduct] = useState(false);

  // Category modal state
  const [catModalOpen, setCatModalOpen] = useState(false);
  const [catName, setCatName] = useState('');
  const [catDescription, setCatDescription] = useState('');
  const [catError, setCatError] = useState<string | null>(null);
  const [savingCat, setSavingCat] = useState(false);
  const [togglingCatId, setTogglingCatId] = useState<string | null>(null);

  const categoryNameById = useMemo(
    () => new Map(categories.map((c) => [c.id, c.name])),
    [categories],
  );

  useEffect(() => {
    if (!accessToken || !activeMembership) {
      return;
    }
    let cancelled = false;

    const isActiveParam =
      statusFilter === 'active' ? true : statusFilter === 'inactive' ? false : undefined;

    void Promise.all([
      fetchProductCategories(accessToken, activeMembership.businessId),
      fetchProducts(accessToken, activeMembership.businessId, {
        search,
        categoryId: categoryFilter || undefined,
        isActive: isActiveParam,
        lowStockOnly,
        limit: 100,
      }),
    ]).then(([catRes, prodRes]) => {
      if (cancelled) {
        return;
      }
      if (!prodRes.success || !prodRes.data) {
        setErrorMessage(getFriendlyApiError(prodRes.error, 'Unable to load products.'));
        setLoading(false);
        return;
      }
      if (catRes.success && catRes.data) {
        setCategories(catRes.data.categories);
      }
      setProducts(prodRes.data.products);
      setErrorMessage(null);
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [
    accessToken,
    activeMembership,
    search,
    categoryFilter,
    statusFilter,
    lowStockOnly,
    reloadTick,
    workspaceTick,
  ]);

  const openCreateModal = () => {
    setEditingProduct(null);
    setPName('');
    setPCategoryId('');
    setPSku('');
    setPBarcode('');
    setPUnit('pcs');
    setPImageUrl('');
    setPSellingPrice('');
    setPCostPrice('0');
    setPOpeningStock('0');
    setPReorderLevel('5');
    setPTaxExempt(false);
    setPIsActive(true);
    setPFormError(null);
    setProductModalOpen(true);
  };

  const openEditModal = (product: ProductItem) => {
    setEditingProduct(product);
    setPName(product.name);
    setPCategoryId(product.categoryId ?? '');
    setPSku(product.sku ?? '');
    setPBarcode(product.barcode ?? '');
    setPUnit(product.unit);
    setPImageUrl(product.imageUrl ?? '');
    setPSellingPrice(String(Number(product.sellingPrice)));
    setPReorderLevel(String(Number(product.reorderLevel)));
    setPTaxExempt(product.isTaxExempt);
    setPIsActive(product.isActive);
    setPFormError(null);
    setProductModalOpen(true);
  };

  const handleSaveProduct = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership) return;
    setPFormError(null);

    if (pName.trim().length < 2) {
      setPFormError('Enter a product name (at least 2 characters).');
      return;
    }
    if (!Number.isFinite(Number(pSellingPrice)) || Number(pSellingPrice) <= 0) {
      setPFormError('Enter a valid selling price greater than 0.');
      return;
    }
    if (pImageUrl.trim() && !isValidClientHttpsUrl(pImageUrl)) {
      setPFormError('Product image must be a valid public HTTPS URL.');
      return;
    }

    setSavingProduct(true);
    const res = editingProduct
      ? await updateProduct(accessToken, activeMembership.businessId, editingProduct.id, {
          name: pName.trim(),
          categoryId: pCategoryId || null,
          sku: pSku.trim() || null,
          barcode: pBarcode.trim() || null,
          unit: pUnit.trim() || 'pcs',
          imageUrl: pImageUrl.trim() || null,
          sellingPrice: Number(pSellingPrice).toFixed(2),
          reorderLevel: Number(pReorderLevel || 0).toFixed(3),
          isTaxExempt: pTaxExempt,
          isActive: pIsActive,
        })
      : await createProduct(accessToken, activeMembership.businessId, {
          name: pName.trim(),
          categoryId: pCategoryId || null,
          sku: pSku.trim() || null,
          barcode: pBarcode.trim() || null,
          unit: pUnit.trim() || 'pcs',
          imageUrl: pImageUrl.trim() || null,
          sellingPrice: Number(pSellingPrice).toFixed(2),
          costPrice: Number(pCostPrice || 0).toFixed(2),
          openingStock: Number(pOpeningStock || 0).toFixed(3),
          reorderLevel: Number(pReorderLevel || 0).toFixed(3),
          isTaxExempt: pTaxExempt,
        });
    setSavingProduct(false);

    if (!res.success) {
      setPFormError(getFriendlyApiError(res.error, 'Unable to save product.'));
      return;
    }

    setProductModalOpen(false);
    pushToast(editingProduct ? 'Product updated.' : 'Product added to catalog.', 'success');
    setReloadTick((n) => n + 1);
  };

  const handleToggleProductStatus = async (product: ProductItem) => {
    if (!accessToken || !activeMembership || !canManage || isReadOnly) return;
    setTogglingId(product.id);
    const res = await updateProduct(accessToken, activeMembership.businessId, product.id, {
      isActive: !product.isActive,
    });
    setTogglingId(null);

    if (!res.success) {
      pushToast(getFriendlyApiError(res.error, 'Unable to update product status.'), 'error');
      return;
    }

    pushToast(
      product.isActive ? `${product.name} marked inactive.` : `${product.name} reactivated.`,
      'success',
    );
    setReloadTick((n) => n + 1);
  };

  const handleCreateCategory = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership) return;
    setCatError(null);
    if (catName.trim().length < 2) {
      setCatError('Category name must be at least 2 characters.');
      return;
    }
    setSavingCat(true);
    const res = await createProductCategory(accessToken, activeMembership.businessId, {
      name: catName.trim(),
      description: catDescription.trim() || null,
    });
    setSavingCat(false);
    if (!res.success) {
      setCatError(getFriendlyApiError(res.error, 'Unable to create category.'));
      return;
    }
    setCatName('');
    setCatDescription('');
    pushToast('Product category created.', 'success');
    setReloadTick((n) => n + 1);
  };

  const handleToggleCategory = async (category: ProductCategory) => {
    if (!accessToken || !activeMembership || isReadOnly) return;
    setTogglingCatId(category.id);
    const res = await updateProductCategory(accessToken, activeMembership.businessId, category.id, {
      isActive: !category.isActive,
    });
    setTogglingCatId(null);
    if (!res.success) {
      setCatError(getFriendlyApiError(res.error, 'Unable to update category.'));
      return;
    }
    pushToast(
      category.isActive ? `Category "${category.name}" deactivated.` : `Category "${category.name}" reactivated.`,
      'success',
    );
    setReloadTick((n) => n + 1);
  };

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={activeMembership?.businessName}
        title="Products & Catalog"
        description={
          canViewCost
            ? 'Manage categories, SKU/barcodes, approved images, selling prices, reorder levels, and moving WAC.'
            : 'Browse selling prices, SKU/barcodes, and live stock availability.'
        }
        actions={
          canManage ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={isReadOnly}
                onClick={() => {
                  setCatError(null);
                  setCatModalOpen(true);
                }}
              >
                New Category
              </Button>
              <Button variant="primary" size="sm" disabled={isReadOnly} onClick={openCreateModal}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>Add Product</span>
              </Button>
            </>
          ) : undefined
        }
      />

      {/* Filter Bar */}
      <Card className="p-4">
        <div className="grid gap-3 md:grid-cols-12 md:items-center">
          <div className="relative md:col-span-4">
            <label htmlFor="product-search" className="sr-only">
              Search products
            </label>
            <Search
              className="pointer-events-none absolute top-3.5 left-3.5 h-4 w-4 text-[#52525B]"
              aria-hidden="true"
            />
            <Input
              id="product-search"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, SKU, or barcode..."
              className="pl-10"
            />
          </div>

          <div className="md:col-span-3">
            <label htmlFor="category-filter" className="sr-only">
              Filter by category
            </label>
            <Select
              id="category-filter"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
            >
              <option value="">All categories</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {!c.isActive ? ' (Inactive)' : ''}
                </option>
              ))}
            </Select>
          </div>

          <div className="md:col-span-3">
            <label htmlFor="status-filter" className="sr-only">
              Filter by status
            </label>
            <Select
              id="status-filter"
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as 'all' | 'active' | 'inactive')
              }
            >
              <option value="all">All statuses</option>
              <option value="active">Active only</option>
              <option value="inactive">Inactive only</option>
            </Select>
          </div>

          <div className="md:col-span-2">
            <CheckboxField
              id="low-stock-filter"
              checked={lowStockOnly}
              onChange={(e) => setLowStockOnly(e.target.checked)}
              label="Low stock"
            />
          </div>
        </div>
      </Card>

      {loading ? (
        <LoadingSkeleton rows={5} label="Loading products..." />
      ) : errorMessage ? (
        <ErrorState
          message={errorMessage}
          onRetry={() => {
            setLoading(true);
            setReloadTick((n) => n + 1);
          }}
        />
      ) : products.length === 0 ? (
        <EmptyState
          title="No products found"
          description={
            search || categoryFilter || lowStockOnly || statusFilter !== 'all'
              ? 'No items matched your current filters. Clear filters to see your full catalog.'
              : 'Add your first product with selling price and optional opening stock to start selling at the counter.'
          }
          action={
            canManage && !isReadOnly ? (
              <Button variant="primary" size="sm" onClick={openCreateModal}>
                Add First Product
              </Button>
            ) : undefined
          }
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7]/60 text-xs text-[#52525B]">
                <tr>
                  <th className="px-5 py-3 font-medium">Product</th>
                  <th className="px-4 py-3 text-right font-medium">Selling Price</th>
                  {canViewCost && <th className="px-4 py-3 text-right font-medium">WAC Cost</th>}
                  <th className="px-4 py-3 text-right font-medium">On Hand / Reorder</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  {canManage && <th className="px-5 py-3 text-right font-medium">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7]">
                {products.map((product) => {
                  const isLow =
                    product.isActive && Number(product.onHand) <= Number(product.reorderLevel);
                  const categoryLabel = product.categoryId
                    ? categoryNameById.get(product.categoryId)
                    : null;
                  return (
                    <tr
                      key={product.id}
                      className={`hover:bg-[#F4F5F7]/40 ${!product.isActive ? 'opacity-70' : ''}`}
                    >
                      <td className="px-5 py-3">
                        <div className="flex items-center gap-3">
                          <ProductThumbnail imageUrl={product.imageUrl} name={product.name} />
                          <div className="min-w-0">
                            <p className="truncate font-medium text-[#18181B]">{product.name}</p>
                            <p className="font-mono-tabular truncate text-xs text-[#52525B]">
                              {product.sku ? `SKU ${product.sku}` : 'No SKU'}
                              {product.barcode ? ` · ${product.barcode}` : ''}
                              {categoryLabel ? ` · ${categoryLabel}` : ''}
                              {product.isTaxExempt ? ' · Tax-exempt' : ''}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right font-mono-tabular font-medium text-[#18181B]">
                        {formatMoney(product.sellingPrice)}
                      </td>
                      {canViewCost && (
                        <td className="px-4 py-3 text-right font-mono-tabular text-xs text-[#52525B]">
                          {formatMoney(product.weightedAvgCost ?? product.costPrice ?? '0')}
                        </td>
                      )}
                      <td className="px-4 py-3 text-right font-mono-tabular">
                        <span
                          className={
                            isLow ? 'font-semibold text-[#D97706]' : 'font-medium text-[#18181B]'
                          }
                        >
                          {formatQty(product.onHand)} {product.unit}
                        </span>
                        <p className="text-[11px] text-[#71717A]">
                          Reorder ≤ {formatQty(product.reorderLevel)}
                        </p>
                      </td>
                      <td className="px-4 py-3 text-xs font-medium">
                        <span className={product.isActive ? 'text-[#16A34A]' : 'text-[#71717A]'}>
                          {product.isActive ? 'Active' : 'Inactive'}
                        </span>
                        {isLow && (
                          <span className="block text-[11px] font-medium text-[#D97706]">
                            Low stock
                          </span>
                        )}
                      </td>
                      {canManage && (
                        <td className="px-5 py-3 text-right">
                          <div className="inline-flex items-center gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={isReadOnly}
                              onClick={() => openEditModal(product)}
                            >
                              Edit
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={isReadOnly || togglingId === product.id}
                              onClick={() => void handleToggleProductStatus(product)}
                            >
                              {product.isActive ? 'Deactivate' : 'Activate'}
                            </Button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Create / Edit Product Modal */}
      <Modal
        open={productModalOpen}
        onClose={() => setProductModalOpen(false)}
        title={editingProduct ? 'Edit Product' : 'Add Product'}
        description={
          editingProduct
            ? 'Update pricing, SKU/barcode, approved image, category, reorder level, or active status. Historical cost stays preserved.'
            : 'Create a catalog item. Initial stock and unit cost initialize moving weighted average cost.'
        }
      >
        <form onSubmit={(e) => void handleSaveProduct(e)} className="space-y-3.5" noValidate>
          {pFormError && <AlertBanner tone="error">{pFormError}</AlertBanner>}

          <FormField id="prod-name" label="Product name" required>
            <Input
              id="prod-name"
              required
              value={pName}
              onChange={(e) => setPName(e.target.value)}
              placeholder="Peak Evaporated Milk 160g"
            />
          </FormField>

          <div className="grid gap-3 sm:grid-cols-2">
            <FormField id="prod-cat" label="Category">
              <Select
                id="prod-cat"
                value={pCategoryId}
                onChange={(e) => setPCategoryId(e.target.value)}
              >
                <option value="">Uncategorized</option>
                {categories
                  .filter((c) => c.isActive || c.id === pCategoryId)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </Select>
            </FormField>

            <FormField id="prod-unit" label="Unit" required>
              <Input
                id="prod-unit"
                value={pUnit}
                onChange={(e) => setPUnit(e.target.value)}
                placeholder="pcs, pack, bag, kg"
              />
            </FormField>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <FormField id="prod-sku" label="SKU (optional)">
              <Input id="prod-sku" mono value={pSku} onChange={(e) => setPSku(e.target.value)} />
            </FormField>

            <FormField id="prod-barcode" label="Barcode (optional)">
              <Input
                id="prod-barcode"
                mono
                value={pBarcode}
                onChange={(e) => setPBarcode(e.target.value)}
              />
            </FormField>
          </div>

          <FormField
            id="prod-image-url"
            label="Approved image URL (optional)"
            hint="Public HTTPS image URL only. Invalid or unsafe links are blocked."
          >
            <div className="flex items-center gap-3">
              <Input
                id="prod-image-url"
                type="url"
                value={pImageUrl}
                onChange={(e) => setPImageUrl(e.target.value)}
                placeholder="https://images.example.com/product.jpg"
              />
              {pImageUrl.trim() && isValidClientHttpsUrl(pImageUrl) ? (
                <ProductThumbnail imageUrl={pImageUrl.trim()} name={pName || 'Product preview'} />
              ) : (
                <div
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#E4E4E7] bg-[#F4F5F7] text-[#71717A]"
                  aria-hidden="true"
                >
                  <ImageIcon className="h-4 w-4" />
                </div>
              )}
            </div>
          </FormField>

          <div className="grid gap-3 sm:grid-cols-2">
            <FormField id="prod-price" label="Selling price (₦)" required>
              <Input
                id="prod-price"
                type="number"
                mono
                step="0.01"
                min="0.01"
                required
                value={pSellingPrice}
                onChange={(e) => setPSellingPrice(e.target.value)}
              />
            </FormField>

            <FormField id="prod-reorder" label="Reorder level">
              <Input
                id="prod-reorder"
                type="number"
                mono
                step="0.001"
                min="0"
                value={pReorderLevel}
                onChange={(e) => setPReorderLevel(e.target.value)}
              />
            </FormField>
          </div>

          {!editingProduct && canViewCost && (
            <div className="grid gap-3 sm:grid-cols-2">
              <FormField id="prod-cost" label="Initial unit cost (₦)">
                <Input
                  id="prod-cost"
                  type="number"
                  mono
                  step="0.01"
                  min="0"
                  value={pCostPrice}
                  onChange={(e) => setPCostPrice(e.target.value)}
                />
              </FormField>
              <FormField id="prod-opening" label="Opening stock">
                <Input
                  id="prod-opening"
                  type="number"
                  mono
                  step="0.001"
                  min="0"
                  value={pOpeningStock}
                  onChange={(e) => setPOpeningStock(e.target.value)}
                />
              </FormField>
            </div>
          )}

          <CheckboxField
            id="prod-tax-exempt"
            checked={pTaxExempt}
            onChange={(e) => setPTaxExempt(e.target.checked)}
            label="Tax-exempt item"
            description="Skip store-wide flat sales tax for this product even when business tax is enabled."
          />

          {editingProduct && (
            <CheckboxField
              id="prod-is-active"
              checked={pIsActive}
              onChange={(e) => setPIsActive(e.target.checked)}
              label="Active in catalog & POS"
              description="Inactive items stay in historical ledgers and reports but cannot be sold at POS."
            />
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setProductModalOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={savingProduct}
              loadingLabel="Saving..."
            >
              {editingProduct ? 'Save changes' : 'Create product'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Categories Modal (Create & Active/Inactive Management) */}
      <Modal
        open={catModalOpen}
        onClose={() => setCatModalOpen(false)}
        title="Product Categories"
        description="Organize your catalog into clear categories. Deactivating a category preserves historical items."
      >
        <div className="space-y-5">
          <form onSubmit={(e) => void handleCreateCategory(e)} className="space-y-3" noValidate>
            {catError && <AlertBanner tone="error">{catError}</AlertBanner>}
            <FormField id="cat-name" label="New category name" required>
              <Input
                id="cat-name"
                required
                value={catName}
                onChange={(e) => setCatName(e.target.value)}
                placeholder="Beverages"
              />
            </FormField>
            <FormField id="cat-desc" label="Description (optional)">
              <Input
                id="cat-desc"
                value={catDescription}
                onChange={(e) => setCatDescription(e.target.value)}
                placeholder="Soft drinks, water, and juices"
              />
            </FormField>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setCatModalOpen(false)}>
                Close
              </Button>
              <Button type="submit" variant="primary" loading={savingCat} loadingLabel="Saving...">
                Create category
              </Button>
            </div>
          </form>

          {categories.length > 0 && (
            <div className="border-t border-[#E4E4E7] pt-4">
              <p className="mb-2 text-xs font-semibold text-[#18181B]">
                Existing categories (<span className="font-mono-tabular">{categories.length}</span>)
              </p>
              <div className="max-h-52 divide-y divide-[#E4E4E7] overflow-y-auto rounded-lg border border-[#E4E4E7]">
                {categories.map((cat) => (
                  <div
                    key={cat.id}
                    className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-[#18181B]">{cat.name}</p>
                      <p className="truncate text-[#71717A]">
                        {cat.isActive ? 'Active' : 'Inactive'}
                        {cat.description ? ` · ${cat.description}` : ''}
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={isReadOnly || togglingCatId === cat.id}
                      onClick={() => void handleToggleCategory(cat)}
                    >
                      {cat.isActive ? 'Deactivate' : 'Activate'}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
}
