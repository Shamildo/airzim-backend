require('dotenv').config();
console.log('SUPABASE_URL:', process.env.SUPABASE_URL);
console.log('SUPABASE_ANON_KEY:', process.env.SUPABASE_ANON_KEY ? 'Loaded (length: ' + process.env.SUPABASE_ANON_KEY.length + ')' : 'NOT LOADED');
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());

// ============================================
// SUPABASE CONNECTION
// ============================================
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_ANON_KEY;
const supabase = createClient(supabaseUrl, supabaseKey);

// ============================================
// HEALTH CHECK
// ============================================
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'Airzim MRO API is running' });
});

// ============================================
// INVENTORY ENDPOINTS
// ============================================

// Get all serviceable inventory
app.get('/api/inventory', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('inventory')
      .select('*')
      .eq('condition', 'Serviceable')
      .gt('current_stock', 0)
      .order('part_number');
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get low stock alerts
app.get('/api/inventory/low-stock', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('inventory')
      .select('*')
      .eq('condition', 'Serviceable')
      .lt('current_stock', supabase.rpc('get_min_stock'));
    
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// ISSUE VOUCHER ENDPOINTS
// ============================================

// Get all pending issue vouchers
app.get('/api/issue-vouchers/pending', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('issue_vouchers')
      .select('*')
      .eq('status', 'Pending')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get issue vouchers by requester
app.get('/api/issue-vouchers/my/:requesterId', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('issue_vouchers')
      .select('*')
      .eq('requester_id', req.params.requesterId)
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create issue voucher
app.post('/api/issue-vouchers', async (req, res) => {
  try {
    const { department, partNumber, quantity, aircraftReg, reason, requesterName, requesterId } = req.body;
    
    // Check stock
    const { data: part } = await supabase
      .from('inventory')
      .select('current_stock')
      .eq('part_number', partNumber)
      .single();
    
    const stockCheckResult = part && part.current_stock >= quantity ? 'In Stock' : 'Out of Stock - PR Created';
    
    // Generate voucher ID
    const voucherId = `IV${Date.now()}`;
    
    const { data, error } = await supabase
      .from('issue_vouchers')
      .insert({
        voucher_id: voucherId,
        department,
        part_number: partNumber,
        quantity,
        aircraft_reg: aircraftReg,
        reason,
        requester_name: requesterName,
        requester_id: requesterId,
        stock_check: stockCheckResult,
        status: 'Pending'
      })
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Approve issue voucher (stores)
app.put('/api/issue-vouchers/:id/approve', async (req, res) => {
  try {
    const { id } = req.params;
    const { approvedBy } = req.body;
    
    // Get voucher
    const { data: voucher } = await supabase
      .from('issue_vouchers')
      .select('*')
      .eq('id', id)
      .single();
    
    if (!voucher) throw new Error('Voucher not found');
    
    // Update stock
    const { data: part } = await supabase
      .from('inventory')
      .select('current_stock')
      .eq('part_number', voucher.part_number)
      .single();
    
    if (part && part.current_stock >= voucher.quantity) {
      await supabase
        .from('inventory')
        .update({ current_stock: part.current_stock - voucher.quantity })
        .eq('part_number', voucher.part_number);
    }
    
    // Update voucher
    const { data, error } = await supabase
      .from('issue_vouchers')
      .update({
        status: 'Approved',
        approved_by: approvedBy,
        approved_date: new Date().toISOString().split('T')[0]
      })
      .eq('id', id)
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Reject issue voucher
app.put('/api/issue-vouchers/:id/reject', async (req, res) => {
  try {
    const { id } = req.params;
    const { approvedBy } = req.body;
    
    const { data, error } = await supabase
      .from('issue_vouchers')
      .update({
        status: 'Rejected',
        approved_by: approvedBy,
        approved_date: new Date().toISOString().split('T')[0]
      })
      .eq('id', id)
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// CREDIT VOUCHER ENDPOINTS
// ============================================

// Create credit voucher (receives parts, updates stock)
app.post('/api/credit-vouchers', async (req, res) => {
  try {
    const { supplier, partNumber, serialNumber, quantity, storeLocation, condition, inspector, notes, createdBy } = req.body;
    
    // Generate voucher number
    const voucherNumber = `CV${Date.now()}`;
    
    // Update or create inventory item
    const { data: existingPart } = await supabase
      .from('inventory')
      .select('*')
      .eq('part_number', partNumber)
      .single();
    
    if (existingPart) {
      await supabase
        .from('inventory')
        .update({ current_stock: existingPart.current_stock + quantity })
        .eq('part_number', partNumber);
    } else {
      await supabase
        .from('inventory')
        .insert({
          part_number: partNumber,
          serial_number: serialNumber,
          description: partNumber,
          current_stock: quantity,
          min_stock: 1,
          store_type: storeLocation,
          condition: condition
        });
    }
    
    // Save credit voucher
    const { data, error } = await supabase
      .from('credit_vouchers')
      .insert({
        voucher_number: voucherNumber,
        supplier,
        part_number: partNumber,
        quantity,
        serial_number: serialNumber,
        store_location: storeLocation,
        condition,
        inspector,
        notes,
        created_by: createdBy
      })
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get credit vouchers
app.get('/api/credit-vouchers', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('credit_vouchers')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(50);
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// INWARD NOTE ENDPOINTS
// ============================================

app.post('/api/inward-notes', async (req, res) => {
  try {
    const { supplier, waybill, parts, receivedBy, createdBy } = req.body;
    const inwardNumber = `IN${Date.now()}`;
    
    const { data, error } = await supabase
      .from('inward_notes')
      .insert({
        inward_number: inwardNumber,
        supplier,
        waybill,
        parts,
        received_by: receivedBy,
        created_by: createdBy
      })
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/inward-notes', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('inward_notes')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(50);
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// PURCHASE REQUISITION ENDPOINTS
// ============================================

// Get all purchase requisitions
app.get('/api/purchase-requisitions', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('purchase_requisitions')
      .select('*')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get pending PRs by role
app.get('/api/purchase-requisitions/pending/:role', async (req, res) => {
  try {
    let query = supabase.from('purchase_requisitions').select('*');
    
    if (req.params.role === 'Maintenance Manager') {
      query = query.eq('manager_approved', false).neq('status', 'Rejected');
    } else if (req.params.role === 'Accounting Officer') {
      query = query.eq('manager_approved', true).eq('accounts_approved', false);
    } else if (req.params.role === 'Procurement Officer') {
      query = query.eq('manager_approved', true).eq('accounts_approved', true).eq('procurement_approved', false);
    }
    
    const { data, error } = await query.order('created_at', { ascending: false });
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create purchase requisition
app.post('/api/purchase-requisitions', async (req, res) => {
  try {
    const { partNumber, quantity, justification, requestedBy, requestedById, supplier, urgency } = req.body;
    const prNumber = `PR${Date.now()}`;
    
    const { data, error } = await supabase
      .from('purchase_requisitions')
      .insert({
        pr_number: prNumber,
        part_number: partNumber,
        quantity,
        justification,
        requested_by: requestedBy,
        requested_by_id: requestedById,
        supplier,
        urgency,
        status: 'Pending Manager Approval'
      })
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Approve PR (Manager)
app.put('/api/purchase-requisitions/:id/approve-manager', async (req, res) => {
  try {
    const { id } = req.params;
    const { approvedBy } = req.body;
    
    const { data, error } = await supabase
      .from('purchase_requisitions')
      .update({
        manager_approved: true,
        status: 'Pending Accounts Approval'
      })
      .eq('id', id)
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Approve PR (Accounts)
app.put('/api/purchase-requisitions/:id/approve-accounts', async (req, res) => {
  try {
    const { id } = req.params;
    
    const { data, error } = await supabase
      .from('purchase_requisitions')
      .update({
        accounts_approved: true,
        status: 'Approved - Ready for PO'
      })
      .eq('id', id)
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// PURCHASE ORDER ENDPOINTS
// ============================================

// Get all purchase orders
app.get('/api/purchase-orders', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('purchase_orders')
      .select('*')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create purchase order
app.post('/api/purchase-orders', async (req, res) => {
  try {
    const { prReference, supplier, unitPrice, expectedDelivery, paymentTerms, createdBy } = req.body;
    
    // Get PR details
    const { data: pr } = await supabase
      .from('purchase_requisitions')
      .select('*')
      .eq('pr_number', prReference)
      .single();
    
    if (!pr) throw new Error('PR not found');
    
    const poNumber = `PO${Date.now()}`;
    const totalAmount = pr.quantity * unitPrice;
    
    // Create PO
    const { data: po, error: poError } = await supabase
      .from('purchase_orders')
      .insert({
        po_number: poNumber,
        pr_reference: prReference,
        part_number: pr.part_number,
        quantity: pr.quantity,
        supplier,
        unit_price: unitPrice,
        total_amount: totalAmount,
        expected_delivery: expectedDelivery,
        payment_terms: paymentTerms,
        status: 'Ordered',
        created_by: createdBy
      })
      .select();
    
    if (poError) throw poError;
    
    // Update PR
    await supabase
      .from('purchase_requisitions')
      .update({
        po_reference: poNumber,
        status: 'PO Created'
      })
      .eq('pr_number', prReference);
    
    res.json(po[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update PO status
app.put('/api/purchase-orders/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    
    const { data, error } = await supabase
      .from('purchase_orders')
      .update({ status })
      .eq('id', id)
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// KADEX ENDPOINTS
// ============================================

app.get('/api/kadex', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('kadex')
      .select('*')
      .order('aircraft');
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/kadex/:id/remove', async (req, res) => {
  try {
    const { id } = req.params;
    
    const { data, error } = await supabase
      .from('kadex')
      .update({
        status: 'Removed',
        removal_date: new Date().toISOString().split('T')[0]
      })
      .eq('id', id)
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/kadex/:id/install', async (req, res) => {
  try {
    const { id } = req.params;
    
    const { data, error } = await supabase
      .from('kadex')
      .update({
        status: 'Installed',
        installed_date: new Date().toISOString().split('T')[0],
        removal_date: null
      })
      .eq('id', id)
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// USERS ENDPOINTS
// ============================================

app.get('/api/users', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('users')
      .select('*')
      .order('name');
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/users/:employeeId', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('users')
      .select('*')
      .eq('employee_id', req.params.employeeId)
      .single();
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// ATTENDANCE ENDPOINTS
// ============================================

app.post('/api/attendance', async (req, res) => {
  try {
    const { employeeId, date, status } = req.body;
    
    const { data, error } = await supabase
      .from('attendance')
      .upsert({
        employee_id: employeeId,
        date,
        status
      })
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/attendance/:date', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('attendance')
      .select('*')
      .eq('date', req.params.date);
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// LEAVE REQUESTS ENDPOINTS
// ============================================

app.post('/api/leave-requests', async (req, res) => {
  try {
    const { employeeId, employeeName, startDate, endDate, reason } = req.body;
    
    const { data, error } = await supabase
      .from('leave_requests')
      .insert({
        employee_id: employeeId,
        employee_name: employeeName,
        start_date: startDate,
        end_date: endDate,
        reason,
        status: 'Pending'
      })
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/leave-requests/pending', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('leave_requests')
      .select('*')
      .eq('status', 'Pending')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/leave-requests/:id/approve', async (req, res) => {
  try {
    const { id } = req.params;
    const { approvedBy } = req.body;
    
    const { data, error } = await supabase
      .from('leave_requests')
      .update({
        status: 'Approved',
        approved_by: approvedBy
      })
      .eq('id', id)
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// NOTIFICATION ENDPOINTS
// ============================================

app.post('/api/notifications', async (req, res) => {
  try {
    const { userId, userEmail, message } = req.body;
    
    const { data, error } = await supabase
      .from('notifications')
      .insert({
        user_id: userId,
        user_email: userEmail,
        message
      })
      .select();
    
    if (error) throw error;
    res.json(data[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/notifications/:userId', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('notifications')
      .select('*')
      .eq('user_id', req.params.userId)
      .eq('is_read', false)
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// START SERVER
// ============================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Airzim MRO API running on port ${PORT}`);
});