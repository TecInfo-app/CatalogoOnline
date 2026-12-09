import { useState, useEffect } from 'react';
import { getOrders, addOrder, updateOrder, deleteOrder, getStoreProfile, getClients } from '../lib/store';
import { Order, Seller } from '../types';
import { OrderList } from '../components/orders/OrderList';
import { OrderForm } from '../components/orders/OrderForm';
import { BACKEND_WORKER_URL, getAsaasEnvSlug, getBackendAuthHeaders } from '../lib/backend-api';

type ViewState = 'list' | 'create';

export function OrdersView({ userEmail, onNavigate, activeSeller }: { userEmail: string, onNavigate: (tab: string) => void, activeSeller?: Seller | null }) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [viewState, setViewState] = useState<ViewState>(() => {
    return sessionStorage.getItem('preselected_order_client') ? 'create' : 'list';
  });
  const [orderToEdit, setOrderToEdit] = useState<Order | null>(null);
  const [orderToDelete, setOrderToDelete] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const canEditOrders = !activeSeller || activeSeller.role === 'Administrador' || activeSeller.permissions.permitirAlterarPedidoGerado;

  useEffect(() => {
    loadOrders();

    const handleSync = () => {
      loadOrders();
    };

    window.addEventListener('vitrine_pay_data_synced', handleSync);
    return () => {
      window.removeEventListener('vitrine_pay_data_synced', handleSync);
    };
  }, [userEmail, activeSeller]);

  const loadOrders = () => {
    let allOrders = getOrders(userEmail);
    if (activeSeller && activeSeller.role === 'Comum' && !activeSeller.permissions.visualizarPedidosOutrosVendedores) {
      allOrders = allOrders.filter(o => o.sellerId === activeSeller.id);
    }
    setOrders(allOrders);
  };

  const handleCreateNew = () => {
    setOrderToEdit(null);
    setViewState('create');
  };

  const handleEditOrder = (order: Order) => {
    setOrderToEdit(order);
    setViewState('create');
  };

  const handleDeleteOrder = (id: string) => {
    setDeleteError(null);
    setOrderToDelete(id);
  };

  const cancelAsaasBillingForOrder = async (order: Order): Promise<{ ok: boolean; error?: string }> => {
    const isSimulated =
      order.asaasStatus === 'SIMULATED' ||
      Boolean(order.asaasPaymentId?.startsWith('sim_')) ||
      Boolean(order.asaasUrl?.includes('/simulado/'));

    if (isSimulated) {
      return { ok: true };
    }

    const hasBoleto =
      order.paymentMethod === 'Boleto' ||
      Boolean(order.paymentMethod?.includes('Boleto')) ||
      Boolean(order.paymentSplits?.some(s => s.method === 'Boleto' || s.method === 'Boleto (Asaas)')) ||
      Boolean(order.asaasPaymentId) ||
      Boolean(order.asaasInstallmentId) ||
      Boolean(order.asaasPaymentIds && order.asaasPaymentIds.length > 0) ||
      Boolean(order.asaasUrl);

    if (!hasBoleto) {
      return { ok: true };
    }

    const profile = getStoreProfile(userEmail);
    const hasRealAsaasReference =
      Boolean(order.asaasPaymentId && !order.asaasPaymentId.startsWith('sim_')) ||
      Boolean(order.asaasInstallmentId && !order.asaasInstallmentId.startsWith('sim_')) ||
      Boolean(order.asaasPaymentIds && order.asaasPaymentIds.some(id => !id.startsWith('sim_')));

    if (!profile.asaasEnabled && !hasRealAsaasReference) {
      return { ok: true };
    }

    try {
      const envSlug = getAsaasEnvSlug(profile.asaasEnvironment);
      const headers = await getBackendAuthHeaders(userEmail);

      const allClients = getClients(userEmail);
      const matchedClient = allClients.find(
        c => (order.clientId && c.id === order.clientId) || c.name === order.clientName
      );
      const clientCnpj = matchedClient?.cnpj?.replace(/\D/g, '') || '';

      const res = await fetch(`${BACKEND_WORKER_URL}/api/asaas/${envSlug}/orders/cancel-billing`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          orderNumber: order.orderNumber,
          clientCnpj,
          asaasPaymentId: order.asaasPaymentId,
          asaasInstallmentId: order.asaasInstallmentId,
          asaasPaymentIds: order.asaasPaymentIds
        })
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 404) {
          return {
            ok: false,
            error: 'O Cloudflare Worker ainda está na versão anterior. Atualize o worker.js para cancelar cobranças com segurança.'
          };
        }
        return {
          ok: false,
          error: data?.error || `Erro HTTP ${res.status} ao cancelar cobrança no Asaas`
        };
      }

      return { ok: true };
    } catch (err: any) {
      console.error('Failed to cancel Asaas payment during order deletion:', err);
      return { ok: false, error: err?.message || 'Erro de conexão com o backend' };
    }
  };

  const handleConfirmDelete = async (forceLocalOnly: boolean = false) => {
    if (!orderToDelete) return;
    const order = orders.find(o => o.id === orderToDelete);
    if (!order) return;

    setIsDeleting(true);
    setDeleteError(null);

    if (!forceLocalOnly) {
      const result = await cancelAsaasBillingForOrder(order);
      if (!result.ok) {
        setIsDeleting(false);
        setDeleteError(
          `Não foi possível cancelar o boleto no Asaas (${result.error}). Você pode tentar novamente ou excluir apenas do aplicativo.`
        );
        return;
      }
    }

    deleteOrder(userEmail, orderToDelete);
    loadOrders();
    setIsDeleting(false);
    setDeleteError(null);
    setOrderToDelete(null);
  };

  const handleSaveOrder = (partialOrder: Partial<Order>) => {
    if (orderToEdit) {
      updateOrder(userEmail, { ...orderToEdit, ...partialOrder } as Order);
    } else {
      const newOrder = { sellerId: activeSeller?.id, ...partialOrder } as Order;
      addOrder(userEmail, newOrder);
    }
    loadOrders();
    setViewState('list');
    setOrderToEdit(null);
  };

  const handleBackToList = () => {
    setViewState('list');
    setOrderToEdit(null);
  };

  return (
    <div className="h-full bg-slate-50/50 p-6 overflow-y-auto relative">
      {viewState === 'list' && (
        <OrderList 
          orders={orders} 
          onCreateNew={handleCreateNew} 
          onEditOrder={handleEditOrder}
          onDeleteOrder={handleDeleteOrder}
          canEditOrders={canEditOrders}
        />
      )}

      {viewState === 'create' && (
        <OrderForm 
          userEmail={userEmail}
          orderToEdit={orderToEdit}
          onSave={handleSaveOrder} 
          onCancel={handleBackToList} 
          onNavigate={onNavigate}
        />
      )}

      {orderToDelete && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg max-w-md w-full p-6 space-y-4 shadow-xl">
            <h3 className="font-bold text-slate-800 text-base">Confirmar Exclusão</h3>
            <p className="text-slate-600 text-xs">
              Tem certeza que deseja excluir este pedido? Se houver cobrança em aberto no Asaas, ela também será cancelada. Esta ação não pode ser desfeita.
            </p>
            {deleteError && (
              <div className="bg-red-50 border border-red-200 text-red-700 text-xs p-3 rounded-md font-medium">
                {deleteError}
              </div>
            )}
            <div className="flex flex-wrap justify-end gap-2 pt-2">
              <button 
                disabled={isDeleting}
                onClick={() => { setOrderToDelete(null); setDeleteError(null); }}
                className="px-4 py-2 text-slate-600 border border-slate-300 rounded text-xs font-semibold hover:bg-slate-50 transition-colors cursor-pointer disabled:opacity-50"
              >
                Cancelar
              </button>
              {deleteError && (
                <button
                  disabled={isDeleting}
                  onClick={() => handleConfirmDelete(true)}
                  className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
                >
                  Excluir apenas do app
                </button>
              )}
              <button 
                disabled={isDeleting}
                onClick={() => handleConfirmDelete(false)}
                className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
              >
                {isDeleting ? 'Cancelando no Asaas...' : deleteError ? 'Tentar novamente' : 'Excluir'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
