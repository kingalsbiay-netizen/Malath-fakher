import { Module } from '@nestjs/common';
import { AuthController } from './modules/access/auth.controller';
import { AuthService } from './modules/access/auth.service';
import { UsersController } from './modules/access/users.controller';
import { UsersService } from './modules/access/users.service';
import { RolesController } from './modules/access/roles.controller';
import { RolesService } from './modules/access/roles.service';
import { BranchesController } from './modules/access/branches.controller';
import { BranchesService } from './modules/access/branches.service';
import { AuditController } from './modules/audit/audit.controller';
import { AuditService } from './modules/audit/audit.service';
import { NightAuditController } from './modules/audit/night-audit.controller';
import { NightAuditService } from './modules/audit/night-audit.service';
import { HealthController } from './modules/platform/health.controller';
import { BuildingsController, FloorsController } from './modules/property/buildings.controller';
import { UnitTypesController } from './modules/property/unit-types.controller';
import { UnitsController } from './modules/property/units.controller';
import { BuildingsService } from './modules/property/buildings.service';
import { UnitTypesService } from './modules/property/unit-types.service';
import { UnitsService } from './modules/property/units.service';
import { PricingController } from './modules/pricing/pricing.controller';
import { PricingService } from './modules/pricing/pricing.service';
import { CrmController } from './modules/crm/crm.controller';
import { CrmService } from './modules/crm/crm.service';
import { ReservationsController, PublicRegistrationController } from './modules/frontdesk/frontdesk.controller';
import { FrontdeskService } from './modules/frontdesk/frontdesk.service';
import { HousekeepingController, MaintenanceController } from './modules/operations/operations.controller';
import { OperationsService } from './modules/operations/operations.service';
import { BillingController } from './modules/billing/billing.controller';
import { BillingService } from './modules/billing/billing.service';
import { DashboardController } from './modules/dashboard/dashboard.controller';
import { DashboardService } from './modules/dashboard/dashboard.service';
import { IntegrationsController } from './modules/integrations/integrations.controller';
import { IntegrationsService } from './modules/integrations/integrations.service';
import { ReportsController } from './modules/reports/reports.controller';
import { ReportsService } from './modules/reports/reports.service';
import { NotificationsService } from './modules/notifications/notifications.service';
import { SyncController } from './modules/sync/sync.controller';
import { SyncService } from './modules/sync/sync.service';

import { AccountingController } from './modules/accounting/accounting.controller';
import { VatPostingService } from './modules/accounting/vat-posting.service';
import { AccountingService } from './modules/accounting/accounting.service';
import { CashReconciliationController } from './modules/accounting/cash-reconciliation.controller';
import { CashReconciliationService } from './modules/accounting/cash-reconciliation.service';
import { AccountingReportsController } from './modules/accounting/accounting-reports.controller';
import { AccountingReportsService } from './modules/accounting/accounting-reports.service';

/**
 * الوحدة الجذرية — Modular Monolith: كل وحدة عمل (Bounded Context) تُحمَّل لاحقاً كـ module مستقل:
 *  core (env/db/crypto/guards)
 *  access  (auth, users, roles, branches)
 *  audit
 *  property / pricing / crm / frontdesk / billing / operations / integrations / platform
 */
@Module({
  controllers: [
    HealthController,
    AuthController,
    UsersController,
    RolesController,
    BranchesController,
    AuditController,
    NightAuditController,
    BuildingsController,
    FloorsController,
    UnitTypesController,
    UnitsController,
    PricingController,
    CrmController,
    ReservationsController,
    PublicRegistrationController,
    HousekeepingController,
    MaintenanceController,
    BillingController,
    DashboardController,
    IntegrationsController,
    ReportsController,
    SyncController,
    AccountingController,
    CashReconciliationController,
    AccountingReportsController,
  ],
  providers: [
    AuthService,
    UsersService,
    RolesService,
    BranchesService,
    AuditService,
    NightAuditService,
    BuildingsService,
    UnitTypesService,
    UnitsService,
    PricingService,
    CrmService,
    FrontdeskService,
    OperationsService,
    BillingService,
    DashboardService,
    IntegrationsService,
    ReportsService,
    SyncService,
    NotificationsService,
    AccountingService,
    CashReconciliationService,
    VatPostingService,
    AccountingReportsService,
  ],
})
export class AppModule {}
