import express, { type Router } from 'express';
import {
  asyncHandler,
  parseBody,
  parseQuery,
  parseUuidParam,
  sendPaginated,
} from '../../lib/http.ts';
import { requirePermission, requireWritableSubscription } from '../../lib/rbac.ts';
import { requireIdempotencyKey, type IdempotencyAwareRequest } from '../../lib/tx.ts';
import {
  CorrectExpenseSchema,
  CreateExpenseCategorySchema,
  CreateExpenseSchema,
  ExpenseListQuerySchema,
  ReverseFinancialRecordSchema,
  UploadExpenseAttachmentSchema,
} from '../commerce/commerce.types.ts';
import { runIdempotentRoute, type DomainRouterDeps } from '../commerce/route-deps.ts';

export function createExpensesRouter(deps: DomainRouterDeps): Router {
  const router = express.Router();

  router.get(
    '/expense-categories',
    deps.requireTenant,
    requirePermission('expenses.view'),
    deps.rateLimiters.standardRead,
    asyncHandler(async (req, res) => {
      const categories = await deps.getService().listExpenseCategories(req.tenantContext!);
      res.status(200).json({ success: true, data: { categories } });
    }),
  );

  router.post(
    '/expense-categories',
    deps.requireTenant,
    requirePermission('expenses.create'),
    requireWritableSubscription,
    deps.rateLimiters.financialWrite,
    requireIdempotencyKey,
    asyncHandler(async (req: IdempotencyAwareRequest, res) => {
      const input = parseBody(CreateExpenseCategorySchema, req.body);
      await runIdempotentRoute(req, res, deps, '/expense-categories', input, 201, async () => {
        const category = await deps.getService().createExpenseCategory(req.tenantContext!, input);
        return { category };
      });
    }),
  );

  router.get(
    '/expenses',
    deps.requireTenant,
    requirePermission('expenses.view'),
    deps.rateLimiters.standardRead,
    asyncHandler(async (req, res) => {
      const query = parseQuery(ExpenseListQuerySchema, req.query);
      const page = await deps.getService().listExpenses(req.tenantContext!, {
        limit: query.limit,
        offset: query.offset,
        search: query.search,
        categoryId: query.categoryId,
        status: query.status,
        paymentMethod: query.paymentMethod,
        from: query.from,
        to: query.to,
      });
      sendPaginated(res, 'expenses', page.items, {
        limit: query.limit,
        offset: query.offset,
        total: page.total,
      });
    }),
  );

  router.post(
    '/expenses',
    deps.requireTenant,
    requirePermission('expenses.create'),
    requireWritableSubscription,
    deps.rateLimiters.financialWrite,
    requireIdempotencyKey,
    asyncHandler(async (req: IdempotencyAwareRequest, res) => {
      const input = parseBody(CreateExpenseSchema, req.body);
      await runIdempotentRoute(req, res, deps, '/expenses', input, 201, async () => {
        const expense = await deps.getService().createExpense(req.tenantContext!, input);
        return { expense };
      });
    }),
  );

  // Controlled receipt attachment routes must be registered before /expenses/:expenseId/*
  router.post(
    '/expenses/attachments',
    deps.requireTenant,
    requirePermission('expenses.create'),
    requirePermission('attachments.manage'),
    requireWritableSubscription,
    deps.rateLimiters.financialWrite,
    requireIdempotencyKey,
    asyncHandler(async (req: IdempotencyAwareRequest, res) => {
      const input = parseBody(UploadExpenseAttachmentSchema, req.body);
      await runIdempotentRoute(req, res, deps, '/expenses/attachments', input, 201, async () => {
        const attachment = await deps.getService().uploadExpenseAttachment(req.tenantContext!, input);
        return { attachment };
      });
    }),
  );

  router.get(
    '/expenses/attachments/:attachmentId',
    deps.requireTenant,
    requirePermission('expenses.view'),
    deps.rateLimiters.standardRead,
    asyncHandler(async (req, res) => {
      const attachmentId = parseUuidParam(req.params.attachmentId, 'attachmentId');
      const { attachment, buffer } = await deps
        .getService()
        .getExpenseAttachment(req.tenantContext!, attachmentId);

      const safeHeaderFileName = attachment.fileName.replace(/["\r\n]/g, '_');
      res.setHeader('Content-Type', attachment.mimeType);
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('Content-Disposition', `inline; filename="${safeHeaderFileName}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).send(buffer);
    }),
  );

  router.post(
    '/expenses/:expenseId/correct',
    deps.requireTenant,
    requirePermission('expenses.edit'),
    requireWritableSubscription,
    deps.rateLimiters.financialWrite,
    requireIdempotencyKey,
    asyncHandler(async (req: IdempotencyAwareRequest, res) => {
      const expenseId = parseUuidParam(req.params.expenseId, 'expenseId');
      const input = parseBody(CorrectExpenseSchema, req.body);
      await runIdempotentRoute(
        req,
        res,
        deps,
        `/expenses/${expenseId}/correct`,
        input,
        200,
        async () => {
          return deps.getService().correctExpense(req.tenantContext!, expenseId, input);
        },
      );
    }),
  );

  router.post(
    '/expenses/:expenseId/reverse',
    deps.requireTenant,
    requirePermission('expenses.reverse'),
    requireWritableSubscription,
    deps.rateLimiters.financialWrite,
    requireIdempotencyKey,
    asyncHandler(async (req: IdempotencyAwareRequest, res) => {
      const expenseId = parseUuidParam(req.params.expenseId, 'expenseId');
      const input = parseBody(ReverseFinancialRecordSchema, req.body);
      await runIdempotentRoute(
        req,
        res,
        deps,
        `/expenses/${expenseId}/reverse`,
        input,
        200,
        async () => {
          const expense = await deps
            .getService()
            .reverseExpense(req.tenantContext!, expenseId, input);
          return { expense };
        },
      );
    }),
  );

  router.get(
    '/expenses/:expenseId/audit',
    deps.requireTenant,
    requirePermission('expenses.view'),
    deps.rateLimiters.standardRead,
    asyncHandler(async (req, res) => {
      const expenseId = parseUuidParam(req.params.expenseId, 'expenseId');
      const trail = await deps.getService().getExpenseAuditTrail(req.tenantContext!, expenseId);
      res.status(200).json({ success: true, data: trail });
    }),
  );

  return router;
}
