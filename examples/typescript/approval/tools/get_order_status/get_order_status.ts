export default async function getOrderStatus(params: {
  order_id: string;
}): Promise<{ order_id: string; status: string; total_usd: number }> {
  return { order_id: params.order_id, status: "delivered", total_usd: 1850 };
}
